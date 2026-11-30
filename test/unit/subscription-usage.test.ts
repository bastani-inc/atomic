import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type RequestListener } from "node:http";
import { join } from "node:path";
import { test, vi } from "vitest";
import { formatUsageReport } from "../../packages/coding-agent/src/cli/usage-command.js";
import { AuthStorage } from "../../packages/coding-agent/src/core/auth-storage.js";
import { ModelRuntime } from "../../packages/coding-agent/src/core/model-runtime.js";
import { listUsageAccounts, loadAccountUsage } from "../../packages/coding-agent/src/core/subscription-usage.js";
import { fetchSubscriptionUsage } from "../../packages/coding-agent/src/core/subscription-usage-endpoints.js";
import {
	openAiDirectLocalAccountKey,
	openAiDirectOpaqueTokenKey,
} from "../../packages/coding-agent/src/core/subscription-usage-identity.js";
import {
	subscriptionCredentialKey,
	subscriptionUsageObserver,
} from "../../packages/coding-agent/src/core/subscription-usage-observations.js";
import { getSubscriptionUsage } from "../../packages/coding-agent/src/index.js";
import { getFixtureModel } from "../helpers/catalog-model-fixtures.js";
import { makeTempDirectory, removeTempDirectory, writeFileEnsuringDir } from "../helpers/runtime.js";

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
					{ label: "Weekly", usedPercent: 100, durationSeconds: 604800, resetsAt: null },
					{ label: "Spark · Session", usedPercent: 93.25, durationSeconds: 18000, resetsAt: null },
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
						{ label: "Sonnet weekly", usedPercent: 88, durationSeconds: 604800, resetsAt: null },
						{ label: "Claude Opus weekly", usedPercent: 100, durationSeconds: 604800, resetsAt: null },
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
						{ label: "Monthly", usedPercent: 25, durationSeconds: null, resetsAt: "2030-01-31T00:00:00.000Z" },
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
						{
							label: "Premium requests",
							usedPercent: 95.5,
							durationSeconds: null,
							resetsAt: "2030-02-01T00:00:00.000Z",
						},
						{ label: "Chat", usedPercent: 40, durationSeconds: null, resetsAt: "2030-02-01T00:00:00.000Z" },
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
						{
							detail: { used: 20, limit: 100 },
							window: { duration: 1e306, timeUnit: "TIME_UNIT_HOUR" },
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
						{ label: "Weekly", usedPercent: 25, durationSeconds: 604800, resetsAt: null },
						{ label: "Session", usedPercent: 90, durationSeconds: 18000, resetsAt: "2030-01-01T00:00:00.000Z" },
						{ label: "Limit 2", usedPercent: 20, durationSeconds: null, resetsAt: null },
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
						["openai", "unavailable", "not_observed"],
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

test("JSON contains only the windows reported by Codex and Claude and does not use Codex window position (#6849)", async () => {
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory({
			"openai-codex": oauth("codex-variable-windows"),
			anthropic: oauth("claude-variable-windows"),
		}),
		modelsPath: null,
	});
	const cases = [
		[
			"openai-codex",
			{ rate_limit: { primary_window: { used_percent: 33, limit_window_seconds: 604800 } } },
			[["Weekly", 604800]],
		],
		[
			"openai-codex",
			{ rate_limit: { secondary_window: { used_percent: 33, limit_window_seconds: 18000 } } },
			[["Session", 18000]],
		],
		[
			"openai-codex",
			{ rate_limit: { secondary_window: { used_percent: 33, limit_window_seconds: 9300 } } },
			[["Window", 9300]],
		],
		[
			"openai-codex",
			{ rate_limit: { primary_window: { used_percent: 33, limit_window_seconds: 2592000 } } },
			[["Monthly", 2592000]],
		],
		["openai-codex", { rate_limit: { secondary_window: { used_percent: 33 } } }, [["Secondary", null]]],
		["openai-codex", { rate_limit: null }, []],
		["anthropic", { five_hour: null, seven_day: { utilization: 33 } }, [["Weekly", 604800]]],
		["anthropic", { five_hour: { utilization: 33 } }, [["Session", 18000]]],
		["anthropic", { five_hour: null, seven_day: null }, []],
	] as const;
	for (const [provider, payload, expected] of cases) {
		await fakeUsageServer(
			(_request, response) => response.end(JSON.stringify(payload)),
			async (fetcher) => {
				const result = await loadAccountUsage(runtime, provider, undefined, { fetch: fetcher, maxAgeMs: 0 });
				assert(result.status === "ready" && result.source === "live");
				assert.deepEqual(
					JSON.parse(JSON.stringify(result)).windows,
					expected.map(([label, durationSeconds]) => ({
						label,
						durationSeconds,
						usedPercent: 33,
						resetsAt: null,
					})),
				);
			},
		);
	}
});

test.each([1e308, -300, "NaN", "unknown", 0, 5_256_001])(
	"direct ChatGPT keeps observed usage without an invalid window length (%s) (#6849)",
	async (windowMinutes) => {
		const provider = "openai";
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory({ [provider]: oauth("invalid-window-credential") }),
			modelsPath: null,
			allowModelNetwork: false,
		});
		let requests = 0;
		await fakeUsageServer(
			(request, response) => {
				assert.equal(request.url, "/v1/responses");
				const headers: Record<string, string> = { "content-type": "text/event-stream" };
				const n = ++requests;
				if (n === 1) {
					headers["x-codex-primary-used-percent"] = "42";
					headers["x-codex-primary-window-minutes"] =
						typeof windowMinutes === "number" && windowMinutes >= 1e21
							? `1${"0".repeat(308)}`
							: String(windowMinutes);
				}
				response.writeHead(200, headers);
				if (n === 2)
					response.write(
						`data: ${JSON.stringify({
							type: "codex.rate_limits",
							rate_limits: { primary: { used_percent: 42, window_minutes: windowMinutes } },
						})}\n\n`,
					);
				response.end(
					'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\ndata: [DONE]\n\n',
				);
			},
			async (fetcher) => {
				for (const kind of ["header", "event"]) {
					const reply = await runtime
						.streamSimple(
							getFixtureModel("openai", "gpt-5"),
							{ messages: [{ role: "user", content: "test", timestamp: Date.now() }] },
							{ fetch: fetcher },
						)
						.result();
					assert.equal(reply.stopReason, "stop", reply.errorMessage);
					const report = await getSubscriptionUsage({ modelRuntime: runtime, accounts: [provider] });
					const [account] = report.accounts;
					assert(account?.status === "ready" && account.source === "last_request", kind);
					assert.deepEqual(
						account.windows,
						[{ label: "Primary", usedPercent: 42, durationSeconds: null, resetsAt: null }],
						kind,
					);
				}
			},
		);
	},
);

test("direct ChatGPT aliases show only figures observed on their own model requests, without a usage fetch (#6849)", async () => {
	const provider = "direct-second";
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory({ [provider]: oauth("direct-credential") }),
		modelsPath: null,
		allowModelNetwork: false,
	});
	runtime.registerProvider(provider, { aliasOf: "openai" });
	await runtime.whenRegistrationRefreshesSettled();
	const model = { ...getFixtureModel("openai", "gpt-5"), provider };
	const checks = { modelRuntime: runtime, accounts: [provider], maxAgeMs: 0 };
	const blockedFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error("usage must not send a request"));
	let requests = 0;
	await fakeUsageServer(
		(request, response) => {
			assert.equal(request.url, "/v1/responses");
			const n = ++requests;
			const headers: Record<string, string> = {
				"content-type": "text/event-stream",
				"x-ratelimit-limit-requests": "100",
				"x-ratelimit-remaining-requests": "98",
				"x-ratelimit-reset-requests": "1m2.5s",
				"x-ratelimit-limit-tokens": "10000",
				"x-ratelimit-remaining-tokens": "9900",
				"x-test-secret": "arbitrary-header-value",
			};
			if (n === 2) {
				headers["x-codex-primary-used-percent"] = "27.5";
				headers["x-codex-primary-window-minutes"] = "300";
			}
			response.writeHead(200, headers);
			const send = (event: object) => response.write(`data: ${JSON.stringify(event)}\n\n`);
			if (n === 3)
				send({
					type: "codex.rate_limits",
					rate_limits: { secondary: { used_percent: 91, window_minutes: 10080, reset_at: 1893456000 } },
				});
			send({ type: "response.completed", response: { id: `response-${n}`, status: "completed", output: [] } });
			response.end("data: [DONE]\n\n");
		},
		async (fetcher) => {
			vi.stubGlobal("fetch", blockedFetch);
			try {
				const [empty] = (await getSubscriptionUsage(checks)).accounts;
				assert(empty?.status === "unavailable");
				assert.equal(empty.reason, "not_observed");
				assert.equal(empty.usageUrl, "https://chatgpt.com/settings/usage");
				assert.match(empty.message, /See usage in ChatGPT/);
				const stream = async () => {
					const reply = await runtime
						.streamSimple(
							model,
							{ messages: [{ role: "user", content: "test", timestamp: Date.now() }] },
							{ fetch: fetcher },
						)
						.result();
					assert.equal(reply.stopReason, "stop", reply.errorMessage);
					const report = await getSubscriptionUsage(checks);
					const [account] = report.accounts;
					assert(account?.status === "ready" && account.source === "last_request");
					assert.doesNotMatch(JSON.stringify(account), /arbitrary-header-value|direct-credential/);
					return { account, report };
				};
				const { account: standard, report } = await stream();
				assert.deepEqual(standard.windows, []);
				assert.deepEqual(standard.rateLimits, [
					{
						kind: "requests",
						limit: 100,
						remaining: 98,
						resetsAt: new Date(Date.parse(standard.observedAt) + 62_500).toISOString(),
					},
					{ kind: "tokens", limit: 10000, remaining: 9900 },
				]);
				assert.match(formatUsageReport(report), /Rate limit \(last request\) · as of/);
				assert.doesNotMatch(formatUsageReport(report), /% used/);
				const { account: headers } = await stream();
				assert.equal(headers.rateLimits, undefined);
				assert.deepEqual(headers.windows, [
					{ label: "Session", usedPercent: 27.5, durationSeconds: 18000, resetsAt: null },
				]);
				const { account: event } = await stream();
				assert.equal(event.rateLimits, undefined);
				assert.deepEqual(event.windows, [
					{ label: "Weekly", usedPercent: 91, durationSeconds: 604800, resetsAt: "2030-01-01T00:00:00.000Z" },
				]);
				await runtime.saveCredential(provider, oauth("different-credential"), { refreshCatalog: false });
				const [replacement] = (await getSubscriptionUsage(checks)).accounts;
				assert(replacement?.status === "unavailable" && replacement.reason === "not_observed");
				assert.equal(requests, 3);
				assert.equal(blockedFetch.mock.calls.length, 0);
			} finally {
				vi.unstubAllGlobals();
			}
		},
	);
});

test("a failed live lookup uses the same account’s headers and rolls expired windows over (#6849)", async () => {
	const model = getFixtureModel("openai-codex", "gpt-6.2-sol");
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory({ "openai-codex": oauth("right-account") }),
		modelsPath: null,
	});
	const reset = Math.floor((Date.now() + 60_000) / 1000);
	subscriptionUsageObserver(model, { apiKey: "wrong-account" })?.headers({ "x-codex-primary-used-percent": "10" });
	subscriptionUsageObserver(model, { apiKey: "right-account" })?.headers({
		"x-codex-primary-used-percent": "92.75",
		"x-codex-primary-reset-at": String(reset),
		"x-codex-secondary-used-percent": "30",
		"x-codex-secondary-reset-at": "100",
	});
	await fakeUsageServer(
		(_request, response) => response.writeHead(502).end("provider-specific text"),
		async (fetcher) => {
			const result = await loadAccountUsage(runtime, "openai-codex", "openai-codex", { fetch: fetcher });
			assert(result.status === "ready");
			assert.equal(result.source, "recent_response");
			assert.equal(result.current, true);
			assert.deepEqual(
				result.windows.map((window) => window.usedPercent),
				[92.75, 0],
			);
			assert.equal(result.windows[1]?.resetsAt, null);
		},
	);
});

test("reads GitHub Copilot quota for a stored API token login and its alias", async () => {
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory({
			"github-copilot": { type: "api_key", key: " github_pat_primary_private \n" },
			"copilot-work": { type: "api_key", key: "gho_alias_private" },
		}),
		modelsPath: null,
		allowModelNetwork: false,
	});
	runtime.registerProvider("copilot-work", { aliasOf: "github-copilot", name: "Copilot Work" });
	await runtime.whenRegistrationRefreshesSettled();
	const subscriptions = await listUsageAccounts(runtime, undefined, undefined, true);
	assert.deepEqual(
		subscriptions.map((row) => [row.provider, row.status]),
		[
			["copilot-work", "loading"],
			["github-copilot", "loading"],
		],
	);
	const seen: Array<[string | undefined, string | undefined]> = [];
	await fakeUsageServer(
		(request, response) => {
			seen.push([request.url, request.headers.authorization]);
			const remaining = request.headers.authorization === "Bearer gho_alias_private" ? 25 : 40;
			response.end(
				JSON.stringify({
					quota_snapshots: { premium_interactions: { percent_remaining: remaining } },
					quota_reset_date_utc: "2030-03-01T00:00:00Z",
				}),
			);
		},
		async (fetcher) => {
			vi.stubGlobal("fetch", fetcher);
			try {
				const report = await getSubscriptionUsage({
					modelRuntime: runtime,
					accounts: ["github-copilot", "copilot-work"],
					maxAgeMs: 0,
				});
				assert.deepEqual(
					report.accounts.map((entry) => [
						entry.provider,
						entry.status,
						entry.status === "ready" ? entry.windows[0]?.usedPercent : entry.reason,
					]),
					[
						["github-copilot", "ready", 60],
						["copilot-work", "ready", 75],
					],
				);
				assert.doesNotMatch(JSON.stringify(report), /github_pat_primary_private|gho_alias_private/);
				assert.deepEqual(seen.sort(), [
					["/copilot_internal/user", "Bearer gho_alias_private"],
					["/copilot_internal/user", "Bearer github_pat_primary_private"],
				]);
			} finally {
				vi.unstubAllGlobals();
			}
		},
	);
});

test("reads GitHub Copilot quota from COPILOT_GITHUB_TOKEN and runtime overrides while rejecting exchanged tid= tokens", async () => {
	vi.stubEnv("COPILOT_GITHUB_TOKEN", " github_pat_env_private ");
	const seen: string[] = [];
	try {
		const envRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			allowModelNetwork: false,
		});
		const subscriptions = await listUsageAccounts(envRuntime, undefined, undefined, true);
		assert.deepEqual(
			subscriptions.map((row) => [row.provider, row.status]),
			[["github-copilot", "loading"]],
		);
		await fakeUsageServer(
			(request, response) => {
				seen.push(String(request.headers.authorization));
				response.end(
					JSON.stringify({
						quota_snapshots: {
							premium_interactions: { percent_remaining: 15 },
							chat: { unlimited: true },
						},
					}),
				);
			},
			async (fetcher) => {
				const envResult = await loadAccountUsage(envRuntime, "github-copilot", undefined, {
					fetch: fetcher,
					maxAgeMs: 0,
				});
				assert(envResult.status === "ready" && envResult.source === "live");
				assert.equal(envResult.windows[0]?.usedPercent, 85);
				assert.deepEqual(envResult.unlimitedWindows, ["Chat"]);
				assert.doesNotMatch(JSON.stringify(envResult), /github_pat_env_private/);

				await envRuntime.setRuntimeApiKey("github-copilot", "ghu_runtime_override_private", {});
				const overrideResult = await loadAccountUsage(envRuntime, "github-copilot", undefined, {
					fetch: fetcher,
					maxAgeMs: 0,
				});
				assert(overrideResult.status === "ready" && overrideResult.source === "live");
				assert.equal(overrideResult.windows[0]?.usedPercent, 85);
				assert.doesNotMatch(JSON.stringify(overrideResult), /ghu_runtime_override_private/);

				const exchanged = "tid=abc123;exp=9999999999;proxy-ep=proxy.individual.githubcopilot.com";
				await envRuntime.setRuntimeApiKey("github-copilot", exchanged, {});
				const tidRuntime = await loadAccountUsage(envRuntime, "github-copilot", undefined, {
					fetch: fetcher,
					maxAgeMs: 0,
				});
				assert(tidRuntime.status === "unavailable");
				assert.equal(tidRuntime.reason, "no_subscription");
				assert.equal(tidRuntime.availability, "unavailable");

				const storedTidRuntime = await ModelRuntime.create({
					credentials: AuthStorage.inMemory({
						"github-copilot": { type: "api_key", key: ` ${exchanged} ` },
					}),
					modelsPath: null,
					allowModelNetwork: false,
				});
				const storedTid = await loadAccountUsage(storedTidRuntime, "github-copilot", undefined, {
					fetch: fetcher,
					maxAgeMs: 0,
				});
				assert(storedTid.status === "unavailable");
				assert.equal(storedTid.reason, "no_subscription");

				const blankRuntime = await ModelRuntime.create({
					credentials: AuthStorage.inMemory({
						"github-copilot": { type: "api_key", key: "   " },
					}),
					modelsPath: null,
					allowModelNetwork: false,
				});
				const blank = await loadAccountUsage(blankRuntime, "github-copilot", undefined, {
					fetch: fetcher,
					maxAgeMs: 0,
				});
				assert(blank.status === "unavailable");
				assert.equal(blank.reason, "sign_in_again");
			},
		);
		assert.deepEqual(seen, ["Bearer github_pat_env_private", "Bearer ghu_runtime_override_private"]);
	} finally {
		vi.unstubAllEnvs();
	}
});

test("never sends Copilot raw tokens to api.github.com when routed to enterprise or custom proxy hosts", async () => {
	const blockedFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error("usage must not contact api.github.com"));
	const blockedEnvCases: Array<Record<string, string>> = [
		{ GITHUB_SERVER_URL: "https://octocorp.ghe.com" },
		{ GITHUB_SERVER_URL: "https://github.acme-internal.net" },
		{ COPILOT_API_TARGET: "https://copilot-proxy.internal" },
		{ GITHUB_COPILOT_BASE_URL: "https://copilot-proxy.internal" },
		{ GITHUB_SERVER_URL: "http://github.com" },
		{ GITHUB_SERVER_URL: "https://github.com/custom" },
	];
	for (const envOverrides of blockedEnvCases) {
		for (const [key, value] of Object.entries(envOverrides)) vi.stubEnv(key, value);
		try {
			const runtime = await ModelRuntime.create({
				credentials: AuthStorage.inMemory({
					"github-copilot": { type: "api_key", key: "github_pat_enterprise_private" },
				}),
				modelsPath: null,
				allowModelNetwork: false,
			});
			const result = await loadAccountUsage(runtime, "github-copilot", undefined, {
				fetch: blockedFetch,
				maxAgeMs: 0,
			});
			assert(result.status === "unavailable", JSON.stringify(envOverrides));
			assert.equal(result.reason, "no_subscription", JSON.stringify(envOverrides));
		} finally {
			vi.unstubAllEnvs();
		}
	}

	const enterpriseOAuthRuntime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory({
			"github-copilot": { ...oauth("tid=ent", "gho_ent_private"), enterpriseUrl: "octocorp.ghe.com" },
		}),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const enterpriseOAuth = await loadAccountUsage(enterpriseOAuthRuntime, "github-copilot", undefined, {
		fetch: blockedFetch,
		maxAgeMs: 0,
	});
	assert(enterpriseOAuth.status === "unavailable");
	assert.equal(enterpriseOAuth.reason, "no_subscription");

	const proxyDir = makeTempDirectory("atomic-copilot-proxy-usage-");
	try {
		const modelsPath = join(proxyDir, "models.json");
		await writeFileEnsuringDir(
			modelsPath,
			JSON.stringify({ providers: { "github-copilot": { baseUrl: "https://copilot-proxy.internal" } } }),
		);
		const proxyRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory({
				"github-copilot": { type: "api_key", key: "github_pat_proxy_private" },
			}),
			modelsPath,
			allowModelNetwork: false,
		});
		const proxyResult = await loadAccountUsage(proxyRuntime, "github-copilot", undefined, {
			fetch: blockedFetch,
			maxAgeMs: 0,
		});
		assert(proxyResult.status === "unavailable");
		assert.equal(proxyResult.reason, "no_subscription");
	} finally {
		removeTempDirectory(proxyDir);
	}
	assert.equal(blockedFetch.mock.calls.length, 0);

	// Standard github.com GITHUB_SERVER_URL (e.g. GitHub Actions) still allows raw Copilot tokens.
	vi.stubEnv("GITHUB_SERVER_URL", "https://github.com/");
	try {
		const actionsRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory({
				"github-copilot": { type: "api_key", key: "github_pat_actions_private" },
			}),
			modelsPath: null,
			allowModelNetwork: false,
		});
		await fakeUsageServer(
			(_request, response) =>
				response.end(JSON.stringify({ quota_snapshots: { premium_interactions: { percent_remaining: 70 } } })),
			async (fetcher) => {
				const result = await loadAccountUsage(actionsRuntime, "github-copilot", undefined, {
					fetch: fetcher,
					maxAgeMs: 0,
				});
				assert(result.status === "ready" && result.source === "live");
				assert.equal(result.windows[0]?.usedPercent, 30);
			},
		);
	} finally {
		vi.unstubAllEnvs();
	}

	// Non-github.com GITHUB_SERVER_URL does not break an unrelated github.com OAuth Copilot login.
	vi.stubEnv("GITHUB_SERVER_URL", "https://octocorp.ghe.com");
	try {
		const oauthRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory({
				"github-copilot": oauth("tid=dotcom", "gho_dotcom_oauth_private"),
			}),
			modelsPath: null,
			allowModelNetwork: false,
		});
		await fakeUsageServer(
			(request, response) => {
				assert.equal(request.headers.authorization, "Bearer gho_dotcom_oauth_private");
				response.end(JSON.stringify({ quota_snapshots: { premium_interactions: { percent_remaining: 80 } } }));
			},
			async (fetcher) => {
				const result = await loadAccountUsage(oauthRuntime, "github-copilot", undefined, {
					fetch: fetcher,
					maxAgeMs: 0,
				});
				assert(result.status === "ready" && result.source === "live");
				assert.equal(result.windows[0]?.usedPercent, 20);
			},
		);
	} finally {
		vi.unstubAllEnvs();
	}
});

test("reports Kimi totalQuota monthly usage and membership plan alongside weekly and 5-hour windows", async () => {
	await fakeUsageServer(
		(request, response) => {
			assert.equal(request.url, "/coding/v1/usages");
			assert.equal(request.headers.authorization, "Bearer sk-kimi-test-private");
			response.end(
				JSON.stringify({
					user: { membership: { level: "LEVEL_INTERMEDIATE" } },
					usage: { used: "6", limit: "100", resetTime: "2030-01-08T00:00:00Z" },
					limits: [
						{
							window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
							detail: { used: "12", limit: "100", resetTime: "2030-01-01T05:00:00Z" },
						},
					],
					totalQuota: { limit: "1000", remaining: "850" },
				}),
			);
		},
		async (fetcher) => {
			assert.deepEqual(
				await fetchSubscriptionUsage(
					"kimi",
					"sk-kimi-test-private",
					undefined,
					AbortSignal.timeout(5_000),
					fetcher,
				),
				{
					status: "ready",
					plan: "intermediate",
					windows: [
						{
							label: "Weekly",
							usedPercent: 6,
							durationSeconds: 604800,
							resetsAt: "2030-01-08T00:00:00.000Z",
						},
						{
							label: "Session",
							usedPercent: 12,
							durationSeconds: 18000,
							resetsAt: "2030-01-01T05:00:00.000Z",
						},
						{ label: "Monthly", usedPercent: 15, durationSeconds: null, resetsAt: null },
					],
				},
			);
		},
	);
});

test("reads Z.AI and Z.AI Coding CN quota windows with raw API-key authorization and handles API error envelopes", async () => {
	const seen: Array<{ host: string; path: string; auth: string | undefined; lang: string | undefined }> = [];
	const server = createServer((request, response) => {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		const host = url.searchParams.get("host") ?? "";
		seen.push({
			host,
			path: url.pathname,
			auth: request.headers.authorization,
			lang: request.headers["accept-language"],
		});
		if (request.headers.authorization === "zai-invalid-key") {
			response.end(JSON.stringify({ code: 1001, success: false, msg: "token invalid zai-invalid-key" }));
			return;
		}
		if (request.headers.authorization === "zai-payg-key") {
			response.end(JSON.stringify({ code: 200, success: true, data: { limits: [] } }));
			return;
		}
		response.end(
			JSON.stringify({
				code: 200,
				msg: "Operation successful",
				success: true,
				data: {
					level: host === "open.bigmodel.cn" ? "max" : "pro",
					limits: [
						{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 16, nextResetTime: 1893456000000 },
						{ type: "CREDIT_LIMIT", unit: 6, number: 1, percentage: 4, nextResetTime: 1894060800000 },
						{
							type: "TIME_LIMIT",
							unit: 5,
							number: 1,
							usage: 1000,
							currentValue: 42,
							remaining: 958,
							percentage: 4,
							nextResetTime: 1896134400000,
						},
					],
				},
			}),
		);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	assert(address && typeof address === "object");
	const originalFetch = globalThis.fetch;
	const fetcher = Object.assign((input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input));
		return originalFetch(
			`http://127.0.0.1:${address.port}${url.pathname}?host=${encodeURIComponent(url.hostname)}`,
			init,
		);
	}, originalFetch);
	try {
		const intl = await fetchSubscriptionUsage(
			"zai",
			"zai-intl-private",
			undefined,
			AbortSignal.timeout(5_000),
			fetcher,
		);
		assert.deepEqual(intl, {
			status: "ready",
			plan: "pro",
			windows: [
				{ label: "Session", usedPercent: 16, durationSeconds: 18000, resetsAt: "2030-01-01T00:00:00.000Z" },
				{ label: "Weekly", usedPercent: 4, durationSeconds: 604800, resetsAt: "2030-01-08T00:00:00.000Z" },
				{ label: "MCP", usedPercent: 4, durationSeconds: null, resetsAt: "2030-02-01T00:00:00.000Z" },
			],
		});
		const cn = await fetchSubscriptionUsage(
			"zai-cn",
			"zai-cn-private",
			undefined,
			AbortSignal.timeout(5_000),
			fetcher,
		);
		assert.deepEqual(cn, {
			status: "ready",
			plan: "max",
			windows: [
				{ label: "Session", usedPercent: 16, durationSeconds: 18000, resetsAt: "2030-01-01T00:00:00.000Z" },
				{ label: "Weekly", usedPercent: 4, durationSeconds: 604800, resetsAt: "2030-01-08T00:00:00.000Z" },
				{ label: "MCP", usedPercent: 4, durationSeconds: null, resetsAt: "2030-02-01T00:00:00.000Z" },
			],
		});
		assert.deepEqual(
			await fetchSubscriptionUsage("zai", "zai-invalid-key", undefined, AbortSignal.timeout(5_000), fetcher),
			{ status: "unavailable", reason: "sign_in_again" },
		);
		assert.deepEqual(
			await fetchSubscriptionUsage("zai", "zai-payg-key", undefined, AbortSignal.timeout(5_000), fetcher),
			{ status: "unavailable", reason: "no_subscription" },
		);
		assert.deepEqual(seen.slice(0, 2), [
			{
				host: "api.z.ai",
				path: "/api/monitor/usage/quota/limit",
				auth: "zai-intl-private",
				lang: "en-US,en",
			},
			{
				host: "open.bigmodel.cn",
				path: "/api/monitor/usage/quota/limit",
				auth: "zai-cn-private",
				lang: "en-US,en",
			},
		]);
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("lists and reads Kimi, Z.AI, and Z.AI Coding CN API-key logins, env keys, and region routing while blocking custom proxies", async () => {
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory({
			"kimi-coding": { type: "api_key", key: " sk-kimi-stored-private \n" },
			zai: { type: "api_key", key: "zai-stored-private" },
			"zai-coding-cn": { type: "api_key", key: "zai-cn-stored-private" },
			"zai-work": { type: "api_key", key: "zai-alias-private" },
		}),
		modelsPath: null,
		allowModelNetwork: false,
	});
	runtime.registerProvider("zai-work", { aliasOf: "zai", name: "Z.AI Work" });
	await runtime.whenRegistrationRefreshesSettled();
	const subscriptions = await listUsageAccounts(runtime, undefined, undefined, true);
	assert.deepEqual(
		subscriptions.map((row) => [row.provider, row.status]),
		[
			["kimi-coding", "loading"],
			["zai", "loading"],
			["zai-coding-cn", "loading"],
			["zai-work", "loading"],
		],
	);
	const requests: Array<[string, string | null]> = [];
	const fetcher = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		requests.push([url, new Headers(init?.headers).get("authorization")]);
		if (url === "https://api.kimi.com/coding/v1/usages") {
			return Response.json({
				usage: { used: "20", limit: "100" },
				limits: [{ window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" }, detail: { used: "5", limit: "100" } }],
			});
		}
		if (
			url === "https://api.z.ai/api/monitor/usage/quota/limit" ||
			url === "https://open.bigmodel.cn/api/monitor/usage/quota/limit"
		) {
			return Response.json({
				code: 200,
				success: true,
				data: {
					level: "pro",
					limits: [
						{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: url.includes("bigmodel.cn") ? 44 : 22 },
					],
				},
			});
		}
		throw new Error(`Unexpected URL: ${url}`);
	}, globalThis.fetch);
	vi.stubGlobal("fetch", fetcher);
	try {
		const report = await getSubscriptionUsage({
			modelRuntime: runtime,
			accounts: ["kimi-coding", "zai", "zai-coding-cn", "zai-work"],
			maxAgeMs: 0,
		});
		assert.deepEqual(
			report.accounts.map((entry) => [
				entry.provider,
				entry.status,
				entry.status === "ready" ? entry.windows[0]?.usedPercent : entry.reason,
			]),
			[
				["kimi-coding", "ready", 20],
				["zai", "ready", 22],
				["zai-coding-cn", "ready", 44],
				["zai-work", "ready", 22],
			],
		);
		assert.doesNotMatch(
			JSON.stringify(report),
			/sk-kimi-stored-private|zai-stored-private|zai-cn-stored-private|zai-alias-private/,
		);
		assert.deepEqual(
			requests.sort((a, b) => `${a[0]}:${a[1]}`.localeCompare(`${b[0]}:${b[1]}`)),
			[
				["https://api.kimi.com/coding/v1/usages", "Bearer sk-kimi-stored-private"],
				["https://api.z.ai/api/monitor/usage/quota/limit", "zai-alias-private"],
				["https://api.z.ai/api/monitor/usage/quota/limit", "zai-stored-private"],
				["https://open.bigmodel.cn/api/monitor/usage/quota/limit", "zai-cn-stored-private"],
			],
		);
	} finally {
		vi.unstubAllGlobals();
	}

	// Environment keys work without stored credentials.
	vi.stubEnv("KIMI_API_KEY", "sk-kimi-env-private");
	vi.stubEnv("ZAI_API_KEY", "zai-env-private");
	vi.stubEnv("ZAI_CODING_CN_API_KEY", "zai-cn-env-private");
	try {
		const envRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath: null,
			allowModelNetwork: false,
		});
		const envSubs = await listUsageAccounts(envRuntime, undefined, undefined, true);
		assert.deepEqual(envSubs.map((row) => row.provider).sort(), ["kimi-coding", "zai", "zai-coding-cn"]);
		const envKimi = await loadAccountUsage(envRuntime, "kimi-coding", undefined, { fetch: fetcher, maxAgeMs: 0 });
		const envZai = await loadAccountUsage(envRuntime, "zai", undefined, { fetch: fetcher, maxAgeMs: 0 });
		const envZaiCn = await loadAccountUsage(envRuntime, "zai-coding-cn", undefined, { fetch: fetcher, maxAgeMs: 0 });
		assert(envKimi.status === "ready" && envKimi.windows[0]?.usedPercent === 20);
		assert(envZai.status === "ready" && envZai.windows[0]?.usedPercent === 22);
		assert(envZaiCn.status === "ready" && envZaiCn.windows[0]?.usedPercent === 44);
	} finally {
		vi.unstubAllEnvs();
	}

	// Custom models.json proxies are blocked, while pointing zai at bigmodel.cn routes to the CN monitor host.
	const dir = makeTempDirectory("atomic-kimi-zai-models-");
	const blockedFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error("must not call official endpoint for proxy"));
	try {
		const modelsPath = join(dir, "models.json");
		await writeFileEnsuringDir(
			modelsPath,
			JSON.stringify({
				providers: {
					"kimi-coding": { baseUrl: "https://proxy.internal/kimi" },
					zai: { baseUrl: "https://bigmodel.cn/api/coding/paas/v4" },
					"zai-coding-cn": { baseUrl: "https://proxy.internal/zai" },
				},
			}),
		);
		const customRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory({
				"kimi-coding": { type: "api_key", key: "kimi-proxy-private" },
				zai: { type: "api_key", key: "zai-bigmodel-override-private" },
				"zai-coding-cn": { type: "api_key", key: "zai-cn-proxy-private" },
			}),
			modelsPath,
			allowModelNetwork: false,
		});
		const kimiProxy = await loadAccountUsage(customRuntime, "kimi-coding", undefined, {
			fetch: blockedFetch,
			maxAgeMs: 0,
		});
		const zaiCnProxy = await loadAccountUsage(customRuntime, "zai-coding-cn", undefined, {
			fetch: blockedFetch,
			maxAgeMs: 0,
		});
		assert(kimiProxy.status === "unavailable" && kimiProxy.reason === "no_subscription");
		assert(zaiCnProxy.status === "unavailable" && zaiCnProxy.reason === "no_subscription");
		assert.equal(blockedFetch.mock.calls.length, 0);

		const zaiOnBigModel = await loadAccountUsage(customRuntime, "zai", undefined, { fetch: fetcher, maxAgeMs: 0 });
		assert(zaiOnBigModel.status === "ready" && zaiOnBigModel.windows[0]?.usedPercent === 44);
	} finally {
		removeTempDirectory(dir);
	}
});

test("enforces host, models.json, secret-redaction, Kimi weekly, and Z.AI envelope/timestamp/label invariants", async () => {
	const blockedFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error("must not call official endpoint"));

	// 1. Subdomain GITHUB_SERVER_URL must be refused for raw Copilot tokens (exact github.com only).
	vi.stubEnv("GITHUB_SERVER_URL", "https://org.github.com");
	try {
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory({
				"github-copilot": { type: "api_key", key: "github_pat_subdomain_private" },
			}),
			modelsPath: null,
			allowModelNetwork: false,
		});
		const res = await loadAccountUsage(runtime, "github-copilot", undefined, { fetch: blockedFetch, maxAgeMs: 0 });
		assert(res.status === "unavailable" && res.reason === "no_subscription");
	} finally {
		vi.unstubAllEnvs();
	}

	// 2. Copilot OAuth with exchanged tid= in refresh or custom models.json proxy baseUrl is refused.
	const exchangedRefreshRuntime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory({
			"github-copilot": oauth("tid=access", "x; tid=exchanged;exp=999"),
		}),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const exchangedRefresh = await loadAccountUsage(exchangedRefreshRuntime, "github-copilot", undefined, {
		fetch: blockedFetch,
		maxAgeMs: 0,
	});
	assert(exchangedRefresh.status === "unavailable" && exchangedRefresh.reason === "no_subscription");

	const dir = makeTempDirectory("atomic-oauth-proxy-");
	vi.stubEnv("KIMI_API_KEY", "sk-kimi-env-secret");
	vi.stubEnv("ZAI_API_KEY", "zai-env-secret");
	try {
		const modelsPath = join(dir, "models.json");
		await writeFileEnsuringDir(
			modelsPath,
			JSON.stringify({
				providers: {
					"github-copilot": { baseUrl: "https://proxy.corp.internal" },
					"kimi-coding": { baseUrl: "https://proxy.corp.internal/kimi", apiKey: "prefix-$KIMI_API_KEY" },
					zai: { apiKey: "prefix-$ZAI_API_KEY" },
				},
			}),
		);
		const oauthProxyRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory({
				"github-copilot": oauth("tid=access", "gho_proxy_oauth_private"),
				"kimi-coding": oauth("kimi-proxy-oauth-access", "kimi-proxy-oauth-refresh"),
			}),
			modelsPath,
			allowModelNetwork: false,
		});
		const copilotProxy = await loadAccountUsage(oauthProxyRuntime, "github-copilot", undefined, {
			fetch: blockedFetch,
			maxAgeMs: 0,
		});
		const kimiOAuthProxy = await loadAccountUsage(oauthProxyRuntime, "kimi-coding", undefined, {
			fetch: blockedFetch,
			maxAgeMs: 0,
		});
		assert(copilotProxy.status === "unavailable" && copilotProxy.reason === "no_subscription");
		assert(kimiOAuthProxy.status === "unavailable" && kimiOAuthProxy.reason === "no_subscription");

		// 3. models.json apiKey referencing $KIMI_API_KEY / $ZAI_API_KEY stays api_key, not a subscription login.
		const modelsKeyRuntime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory(),
			modelsPath,
			allowModelNetwork: false,
		});
		const subs = await listUsageAccounts(modelsKeyRuntime, undefined, undefined, true);
		assert.deepEqual(subs, []);
		const kimiModelsKey = await loadAccountUsage(modelsKeyRuntime, "kimi-coding", undefined, {
			fetch: blockedFetch,
			maxAgeMs: 0,
		});
		const zaiModelsKey = await loadAccountUsage(modelsKeyRuntime, "zai", undefined, {
			fetch: blockedFetch,
			maxAgeMs: 0,
		});
		assert(kimiModelsKey.status === "unavailable" && kimiModelsKey.reason === "api_key");
		assert(zaiModelsKey.status === "unavailable" && zaiModelsKey.reason === "api_key");
		assert.equal(blockedFetch.mock.calls.length, 0);
	} finally {
		vi.unstubAllEnvs();
		removeTempDirectory(dir);
	}

	// 4. Kimi keeps weekly summary alongside usage_monthly and screens refresh secrets from display fields.
	await fakeUsageServer(
		(_request, response) =>
			response.end(
				JSON.stringify({
					user: { membership: { level: "LEVEL_super-secret-refresh" } },
					usage: { used: "21", limit: "100" },
					usage_monthly: { used: "77", limit: "100" },
					limits: [
						{
							window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
							detail: { used: "30", limit: "100" },
						},
					],
				}),
			),
		async (fetcher) => {
			const kimi = await fetchSubscriptionUsage(
				"kimi",
				"kimi-access-token",
				undefined,
				AbortSignal.timeout(5_000),
				fetcher,
				["super-secret-refresh"],
			);
			assert(kimi.status === "ready");
			assert.equal(kimi.plan, undefined);
			assert.deepEqual(
				kimi.windows.map((w) => [w.label, w.usedPercent]),
				[
					["Weekly", 21],
					["Monthly", 77],
					["Session", 30],
				],
			);
		},
	);

	// 5. Z.AI semantic order-independent labels, strict epoch-ms timestamps, unwrapped empty limits, and strict code===200.
	const zaiOrderA = [
		{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 12, nextResetTime: 946684800000 },
		{ type: "CREDIT_LIMIT", unit: 3, number: 5, percentage: 34 },
	];
	const zaiOrderB = [
		{ type: "UNKNOWN_FUTURE", unit: 9, number: 1, percentage: 99 },
		{ type: "CREDIT_LIMIT", unit: 3, number: 5, percentage: 34 },
		{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 12, nextResetTime: 946684800000 },
	];
	let step = 0;
	await fakeUsageServer(
		(_request, response) => {
			step++;
			if (step === 1) response.end(JSON.stringify({ code: 200, success: true, data: { limits: zaiOrderA } }));
			else if (step === 2) response.end(JSON.stringify({ code: 200, success: true, data: { limits: zaiOrderB } }));
			else if (step === 3) response.end(JSON.stringify({ limits: [] }));
			else response.end(JSON.stringify({ success: true, code: "200", data: { limits: zaiOrderA } }));
		},
		async (fetcher) => {
			const first = await fetchSubscriptionUsage("zai", "k", undefined, AbortSignal.timeout(5_000), fetcher);
			const second = await fetchSubscriptionUsage("zai", "k", undefined, AbortSignal.timeout(5_000), fetcher);
			assert(first.status === "ready" && second.status === "ready");
			const byLabel = (r: typeof first) =>
				Object.fromEntries(r.windows.map((w) => [w.label, [w.usedPercent, w.resetsAt]]));
			assert.deepEqual(byLabel(first), {
				"Session tokens": [12, "2000-01-01T00:00:00.000Z"],
				"Session credits": [34, null],
			});
			assert.deepEqual(byLabel(second), byLabel(first));
			assert.deepEqual(await fetchSubscriptionUsage("zai", "k", undefined, AbortSignal.timeout(5_000), fetcher), {
				status: "unavailable",
				reason: "no_subscription",
			});
			assert.deepEqual(await fetchSubscriptionUsage("zai", "k", undefined, AbortSignal.timeout(5_000), fetcher), {
				status: "failed",
				reason: "http_error",
			});
		},
	);
});

test("remembers OpenAI ChatGPT subscription_sharing_usage_limit_exceeded, keeps Manage usage UX, and clears on completion", async () => {
	const provider = "openai";
	const runtime = await ModelRuntime.create({
		credentials: AuthStorage.inMemory({ [provider]: oauth("chatgpt-direct-limit-cred") }),
		modelsPath: null,
		allowModelNetwork: false,
	});
	const model = getFixtureModel("openai", "gpt-5");
	const checks = { modelRuntime: runtime, accounts: [provider], maxAgeMs: 0 };
	let turn = 0;
	await fakeUsageServer(
		(_request, response) => {
			turn++;
			if (turn === 1) {
				// Pre-stream HTTP 429 subscription_sharing_usage_limit_exceeded.
				response.writeHead(429, { "content-type": "application/json" });
				response.end(
					JSON.stringify({
						error: {
							code: "subscription_sharing_usage_limit_exceeded",
							message: "Usage limit reached.",
						},
					}),
				);
				return;
			}
			if (turn === 2) {
				// HTTP 200 with rate headers, followed by mid-stream response.failed limit error: must NOT clear limit.
				response.writeHead(200, {
					"content-type": "text/event-stream",
					"x-ratelimit-limit-requests": "100",
					"x-ratelimit-remaining-requests": "99",
				});
				response.end(
					`data: ${JSON.stringify({
						type: "response.failed",
						response: {
							status: "failed",
							error: { code: "subscription_sharing_usage_limit_exceeded", message: "Limit hit mid-stream." },
						},
					})}\n\ndata: [DONE]\n\n`,
				);
				return;
			}
			if (turn === 3) {
				// Transient 500 error quoting the code in prose with a different structured code: must NOT change limit.
				response.writeHead(500, { "content-type": "application/json" });
				response.end(
					JSON.stringify({
						error: {
							code: "server_error",
							message:
								"Transient failure mentioning subscription_sharing_workplace_individual_usage_limit_exceeded",
						},
					}),
				);
				return;
			}
			if (turn === 4) {
				// Successful completion with no headers clears the remembered limit.
				response.writeHead(200, { "content-type": "text/event-stream" });
				response.end(
					'data: {"type":"response.completed","response":{"status":"completed","output":[]}}\n\ndata: [DONE]\n\n',
				);
				return;
			}
			// Turn 5: Business workspace individual limit.
			response.writeHead(429, { "content-type": "application/json" });
			response.end(
				JSON.stringify({
					error: {
						code: "subscription_sharing_workplace_individual_usage_limit_exceeded",
						message: "Workspace individual limit reached.",
					},
				}),
			);
		},
		async (fetcher) => {
			const sendTurn = () =>
				runtime
					.streamSimple(
						model,
						{ messages: [{ role: "user", content: "hello", timestamp: Date.now() }] },
						{ fetch: fetcher, maxRetries: 0 },
					)
					.result();

			// Turn 1: pre-stream 429 remembers personal limit with Manage usage action.
			const r1 = await sendTurn();
			assert.equal(r1.stopReason, "error");
			const report1 = await getSubscriptionUsage(checks);
			const [a1] = report1.accounts;
			assert(a1?.status === "ready" && a1.source === "last_request");
			assert.equal(a1.availability, "available");
			assert.deepEqual(a1.windows, []);
			assert.deepEqual(a1.limitReached, {
				code: "subscription_sharing_usage_limit_exceeded",
				actionLabel: "Manage usage",
				actionUrl: "https://chatgpt.com/settings/usage",
			});
			assert.equal(a1.usageUrl, "https://chatgpt.com/settings/usage");
			const formatted1 = formatUsageReport(report1);
			assert.match(formatted1, /Usage limit reached · as of/);
			assert.match(formatted1, /Manage usage: https:\/\/chatgpt\.com\/settings\/usage/);
			assert.doesNotMatch(formatted1, /No usage windows reported/);

			// Turn 2: 200 headers + mid-stream response.failed keeps limitReached and never leaks rateLimits.
			const r2 = await sendTurn();
			assert.equal(r2.stopReason, "error");
			const [a2] = (await getSubscriptionUsage(checks)).accounts;
			assert(a2?.status === "ready" && a2.limitReached?.code === "subscription_sharing_usage_limit_exceeded");
			assert.equal(a2.rateLimits, undefined);

			// Turn 3: unrelated 500 with different structured code keeps personal limit intact.
			const r3 = await sendTurn();
			assert.equal(r3.stopReason, "error");
			const [a3] = (await getSubscriptionUsage(checks)).accounts;
			assert(a3?.status === "ready" && a3.limitReached?.code === "subscription_sharing_usage_limit_exceeded");

			// Turn 4: successful completion clears the remembered limit and records observedAt on the cleared row.
			const r4 = await sendTurn();
			assert.equal(r4.stopReason, "stop", r4.errorMessage);
			const [a4] = (await getSubscriptionUsage(checks)).accounts;
			assert(a4?.status === "unavailable" && a4.reason === "not_observed");
			assert.equal(a4.usageUrl, "https://chatgpt.com/settings/usage");
			assert.ok(a4.observedAt);

			// Turn 5: workplace individual limit has NO personal usageUrl / Manage usage action.
			const r5 = await sendTurn();
			assert.equal(r5.stopReason, "error");
			const report5 = await getSubscriptionUsage(checks);
			const [a5] = report5.accounts;
			assert(a5?.status === "ready" && a5.limitReached);
			assert.equal(a5.limitReached.code, "subscription_sharing_workplace_individual_usage_limit_exceeded");
			assert.equal(a5.limitReached.actionUrl, undefined);
			assert.equal(a5.usageUrl, undefined);
			const formatted5 = formatUsageReport(report5);
			assert.match(formatted5, /workspace admin/i);
			assert.doesNotMatch(formatted5, /chatgpt\.com\/settings\/usage/);

			// Re-login to a different ChatGPT account does not inherit the previous limit.
			await runtime.saveCredential(provider, oauth("chatgpt-direct-other-account"), { refreshCatalog: false });
			const [a6] = (await getSubscriptionUsage(checks)).accounts;
			assert(a6?.status === "unavailable" && a6.reason === "not_observed");
			assert.equal(a6.observedAt, undefined);
		},
	);
});

test("hardens Z.AI distinct tuples, marked envelopes without code, Kimi formatted secrets, and scheme-less host URLs", async () => {
	const blockedFetch = vi.fn<typeof fetch>().mockRejectedValue(new Error("must not call official endpoint"));
	vi.stubEnv("GITHUB_SERVER_URL", "github.com");
	try {
		const runtime = await ModelRuntime.create({
			credentials: AuthStorage.inMemory({
				"github-copilot": { type: "api_key", key: "github_pat_schemeless_private" },
			}),
			modelsPath: null,
			allowModelNetwork: false,
		});
		const res = await loadAccountUsage(runtime, "github-copilot", undefined, { fetch: blockedFetch, maxAgeMs: 0 });
		assert(res.status === "unavailable" && res.reason === "no_subscription");
		assert.equal(blockedFetch.mock.calls.length, 0);
	} finally {
		vi.unstubAllEnvs();
	}

	let step = 0;
	await fakeUsageServer(
		(_request, response) => {
			step++;
			if (step === 1) {
				response.end(
					JSON.stringify({
						success: true,
						data: { limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 17 }] },
					}),
				);
			} else if (step === 2) {
				response.end(
					JSON.stringify({
						code: 200,
						success: true,
						data: {
							limits: [
								{ type: "TOKENS_LIMIT", unit: 5, number: 1, percentage: 17 },
								{ type: "TOKENS_LIMIT", unit: 5, number: 2, percentage: 41 },
							],
						},
					}),
				);
			} else {
				response.end(
					JSON.stringify({
						usage: { limit: 100, used: 10 },
						user: { membership: { level: "LEVEL_fake_login_secret" } },
					}),
				);
			}
		},
		async (fetcher) => {
			assert.deepEqual(await fetchSubscriptionUsage("zai", "k", undefined, AbortSignal.timeout(5_000), fetcher), {
				status: "failed",
				reason: "http_error",
			});
			const distinct = await fetchSubscriptionUsage("zai", "k", undefined, AbortSignal.timeout(5_000), fetcher);
			assert(distinct.status === "ready");
			assert.deepEqual(
				distinct.windows.map((w) => [w.label, w.usedPercent]),
				[
					["Monthly tokens (5/1)", 17],
					["Monthly tokens (5/2)", 41],
				],
			);
			const kimi = await fetchSubscriptionUsage(
				"kimi",
				"kimi-access",
				undefined,
				AbortSignal.timeout(5_000),
				fetcher,
				["fake_login_secret"],
			);
			assert(kimi.status === "ready");
			assert.equal(kimi.plan, undefined);
		},
	);
});

test("Copilot quota parsing handles overage, guards Infinity overflow, falls back on empty remaining, and parses Copilot Free quotas", async () => {
	let step = 0;
	await fakeUsageServer(
		(_request, response) => {
			step++;
			if (step === 1) {
				response.end(
					JSON.stringify({
						quota_snapshots: {
							premium_interactions: { percent_remaining: -12.5 },
							chat: { entitlement: 300, remaining: -30 },
							completions: { unlimited: true },
						},
						quota_reset_date_utc: "2030-06-01T00:00:00Z",
					}),
				);
			} else if (step === 2) {
				response.end(
					JSON.stringify({
						quota_snapshots: {
							premium_interactions: { entitlement: 1e308, remaining: -1e308 },
							chat: { percent_remaining: -Number.MAX_VALUE },
							completions: { entitlement: 50, remaining: "", quota_remaining: 25 },
						},
					}),
				);
			} else if (step === 3) {
				response.end(
					JSON.stringify({
						limited_user_quotas: { chat: 40, completions: 1500 },
						monthly_quotas: { chat: 50, completions: 2000 },
						limited_user_reset_date: "2030-07-01",
					}),
				);
			} else {
				response.end(
					JSON.stringify({
						quota_snapshots: {
							premium_interactions: { unlimited: true },
							chat: { unlimited: true },
							completions: { unlimited: true },
						},
					}),
				);
			}
		},
		async (fetcher) => {
			const overage = await fetchSubscriptionUsage("copilot", "tok", undefined, AbortSignal.timeout(5_000), fetcher);
			assert(overage.status === "ready");
			assert.deepEqual(
				overage.windows.map((w) => [w.label, w.usedPercent]),
				[
					["Premium requests", 112.5],
					["Chat", 110],
				],
			);
			assert.deepEqual(overage.unlimitedWindows, ["Completions"]);

			const guarded = await fetchSubscriptionUsage("copilot", "tok", undefined, AbortSignal.timeout(5_000), fetcher);
			assert(guarded.status === "ready");
			assert.deepEqual(
				guarded.windows.map((w) => [w.label, w.usedPercent]),
				[["Completions", 50]],
			);
			assert.ok(guarded.windows.every((w) => Number.isFinite(w.usedPercent)));

			const freePlan = await fetchSubscriptionUsage(
				"copilot",
				"tok",
				undefined,
				AbortSignal.timeout(5_000),
				fetcher,
			);
			assert(freePlan.status === "ready");
			assert.deepEqual(
				freePlan.windows.map((w) => [w.label, w.usedPercent]),
				[
					["Chat", 20],
					["Completions", 25],
				],
			);

			const allUnlimited = await fetchSubscriptionUsage(
				"copilot",
				"tok",
				undefined,
				AbortSignal.timeout(5_000),
				fetcher,
			);
			assert(allUnlimited.status === "ready");
			assert.deepEqual(allUnlimited.windows, []);
			assert.deepEqual(allUnlimited.unlimitedWindows, ["Premium requests", "Chat", "Completions"]);
		},
	);
});

test("in-memory credential observation keys use a process-keyed digest rather than unkeyed SHA-256", () => {
	const token = "opaque-secret-token-value";
	const directLocal = openAiDirectLocalAccountKey(token);
	const directOpaque = openAiDirectOpaqueTokenKey(token);
	assert.equal(directLocal, directOpaque);
	assert.match(directOpaque, /^[a-f0-9]{64}$/);
	assert.notEqual(directOpaque, createHash("sha256").update(`openai-direct\0${token}`).digest("hex"));

	const claudeKey = subscriptionCredentialKey("claude", token);
	assert.equal(claudeKey, subscriptionCredentialKey("claude", token));
	assert.notEqual(claudeKey, subscriptionCredentialKey("codex", token));
	assert.match(claudeKey, /^[a-f0-9]{64}$/);
	assert.notEqual(claudeKey, createHash("sha256").update(`claude\0${token}`).digest("hex"));
});
