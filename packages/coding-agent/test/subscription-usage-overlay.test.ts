import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { visibleWidth } from "@bastani/atomic-tui";
import { test, vi } from "vitest";
import { getFixtureModel } from "../../../test/helpers/catalog-model-fixtures.js";
import { NODE_TS_SOURCE_HOOK } from "../../../test/helpers/node-ts-sources.js";
import {
	makeTempDirectory,
	moduleDir,
	removeTempDirectory,
	spawnSyncCollect,
	writeFileEnsuringDir,
} from "../../../test/helpers/runtime.js";
import type { AccountUsage, SubscriptionUsageReport, UsageRow } from "../src/core/subscription-usage.js";
import type { UsageWindow } from "../src/core/subscription-usage-endpoints.js";
import { UsageSelector } from "../src/modes/interactive/components/usage-selector.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { getSubscriptionUsage } from "../src/subscription-usage-sdk.js";
import { ESCAPE, startMainChat } from "./helpers/main-chat-terminal.js";

test("renders readable 80-column usage, then refreshes and closes without color (#6849)", async () => {
	vi.stubEnv("NO_COLOR", "");
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2030-01-01T00:00:00Z"));
	initTheme("dark");
	const codex = { provider: "openai-codex", name: "OpenAI Codex", current: true };
	const loading = Promise.withResolvers<AccountUsage>();
	const updated = Promise.withResolvers<void>();
	const rows: UsageRow[] = [
		{ ...codex, status: "loading" },
		{
			provider: "openai-api",
			name: "OpenAI (API key)",
			current: false,
			status: "unavailable",
			reason: "api_key",
			message: "API key: billed per token.",
		},
	];
	const requests: boolean[] = [];
	let closed = false;
	const selector = new UsageSelector({
		list: async () => [...rows],
		load: async (_provider, refresh) => {
			requests.push(refresh);
			if (refresh) updated.resolve();
			return loading.promise;
		},
		close: () => {
			closed = true;
		},
		requestRender() {},
		terminalRows: () => 24,
	});
	try {
		await vi.waitFor(() =>
			assert.match(selector.render(80).join("\n"), /OpenAI Codex · Current[\s\S]+Loading usage/),
		);
		loading.resolve({
			...codex,
			status: "ready",
			source: "live",
			resetCredits: 0,
			windows: [
				{ label: "Session", usedPercent: 98.25, durationSeconds: 18000, resetsAt: "2030-01-01T02:14:00Z" },
				{ label: "Weekly", usedPercent: 100, durationSeconds: 604800, resetsAt: "2030-01-04T05:00:00Z" },
			],
		});
		await vi.waitFor(() => {
			for (const width of [80, 42]) {
				const lines = selector.render(width);
				assert(lines.every((line) => visibleWidth(line) <= width));
				const text = lines.join("\n");
				assert.doesNotMatch(text, /\x1b/);
				assert.match(text, /█{11}░\s+98\.25% used/);
				assert.match(text, /█{12}\s+100% used/);
				assert.match(text, /Resets in 2 h 14 min ·\s+\p{L}+/u);
				assert.match(text, /Reset credits: 0 available/);
				assert.match(text, /API key: billed per token\./);
			}
		});
		selector.handleInput("r");
		await updated.promise;
		selector.handleInput(ESCAPE);
		assert.deepEqual(requests, [false, true]);
		assert.equal(closed, true);
	} finally {
		selector.dispose();
		vi.useRealTimers();
		vi.unstubAllEnvs();
		initTheme("dark");
	}
});

test.each([
	["weekly only", { label: "Weekly", usedPercent: 41, durationSeconds: 604800, resetsAt: null }, /Weekly \(7 d\)/],
	[
		"five hours only",
		{ label: "Session", usedPercent: 41, durationSeconds: 18000, resetsAt: null },
		/Session \(5 h\)/,
	],
	[
		"other duration",
		{ label: "Window", usedPercent: 41, durationSeconds: 9300, resetsAt: null },
		/Window \(2 h 35 min\)/,
	],
	[
		"unknown duration",
		{ label: "Provider limit", usedPercent: 41, durationSeconds: null, resetsAt: null },
		/Provider limit\s+/,
	],
	["no windows", undefined, /No usage windows reported\./],
] satisfies Array<[string, UsageWindow | undefined, RegExp]>)(
	"displays %s without placeholder bars (#6849)",
	async (_case, window, label) => {
		initTheme("dark");
		const account = { provider: "openai-codex", name: "OpenAI Codex", current: true };
		const view = new UsageSelector({
			list: async () => [{ ...account, status: "ready", source: "live", windows: window ? [window] : [] }],
			load: async () => {
				throw new Error("the report was already loaded");
			},
			requestRender() {},
			close() {},
			terminalRows: () => 24,
		});
		try {
			await vi.waitFor(() => {
				const output = view.render(80).join("\n");
				assert.match(output, label);
				assert.equal(output.match(/% used/g)?.length ?? 0, window ? 1 : 0);
			});
		} finally {
			view.dispose();
		}
	},
);

test("invalid usage window lengths stay unknown in the overlay, CLI JSON, RPC, and SDK (#6849)", async () => {
	const kimiEndpoint = "https://api.kimi.com/coding/v1/usages";
	const responsesEndpoint = "https://api.openai.com/v1/responses";
	const invalidKimi = [
		["Negative", -1, "TIME_UNIT_MINUTE"],
		["Not finite", "NaN", "TIME_UNIT_MINUTE"],
		["Nonnumeric", "invalid", "TIME_UNIT_MINUTE"],
		["Invalid unit", 300, "NOT_A_MINUTE"],
	] as const;
	const window = (label: string, usedPercent: number) => ({
		label,
		usedPercent,
		durationSeconds: null,
		resetsAt: null,
	});
	const fixtures = [
		{
			name: "header",
			headers: { "x-codex-primary-used-percent": "50", "x-codex-primary-window-minutes": `1${"0".repeat(308)}` },
			event: undefined,
			limits: [
				{
					window: { duration: 1e306, timeUnit: "TIME_UNIT_HOUR" },
					detail: { limit: 10, remaining: 4, name: "Plan" },
				},
			],
			kimiWindows: [window("Plan", 60)],
			visible: /Plan.*60% used/,
		},
		{
			name: "event",
			headers: {} as Record<string, string>,
			event: { type: "codex.rate_limits", rate_limits: { primary: { used_percent: 50, window_minutes: 1e308 } } },
			limits: invalidKimi.map(([name, duration, timeUnit]) => ({
				name,
				detail: { used: 42, limit: 100 },
				window: { duration, timeUnit },
			})),
			kimiWindows: invalidKimi.map(([label]) => window(label, 42)),
			visible: /Invalid unit.*42% used/,
		},
	];
	const model = getFixtureModel("openai", "gpt-5");
	const context = { messages: [{ role: "user" as const, content: "test", timestamp: Date.now() }] };
	const credential = {
		type: "oauth" as const,
		access: "fixture-access",
		refresh: "fixture-refresh",
		expires: Date.now() + 3_600_000,
	};
	const chat = await startMainChat("isolated");
	const agentDir = makeTempDirectory("atomic-usage-window-");
	const originalFetch = globalThis.fetch;
	const fetchSpy = vi.spyOn(globalThis, "fetch");
	const accounts = ["openai", "kimi-coding"] as const;
	try {
		delete process.env.ATOMIC_OFFLINE; // Only the two usage fixtures below need to answer.
		assert(chat.pair);
		const { engine, runtime } = chat.pair;
		const modelRuntime = engine.session.modelRuntime;
		const cwd = join(moduleDir(import.meta.url), "..");
		const source = (path: string) => JSON.stringify(pathToFileURL(join(cwd, "src", path)).href);
		for (const { name, headers, event, limits, kimiWindows, visible } of fixtures) {
			const kimiPayload = { data: { limits } };
			const expected = { openai: [window("Primary", 50)], "kimi-coding": kimiWindows };
			const assertWindows = (report: SubscriptionUsageReport) => {
				for (const provider of accounts) {
					const account = report.accounts.find((row) => row.provider === provider);
					assert(account?.status === "ready", provider);
					assert.deepEqual(account.windows, expected[provider]);
				}
			};
			const credentials = { openai: { ...credential, access: `fixture-${name}` }, "kimi-coding": credential };
			for (const provider of accounts)
				await modelRuntime.saveCredential(provider, credentials[provider], { refreshCatalog: false });
			await writeFileEnsuringDir(join(agentDir, "auth.json"), JSON.stringify(credentials));
			const streamHeaders = { "content-type": "text/event-stream", ...headers };
			const completed = { type: "response.completed", response: { status: "completed", output: [] } };
			const streamBody = [event, completed]
				.filter(Boolean)
				.map((value) => `data: ${JSON.stringify(value)}\n\n`)
				.join("");
			fetchSpy.mockImplementation((input, init) => {
				if (String(input) === kimiEndpoint) return Promise.resolve(Response.json(kimiPayload));
				if (String(input) === responsesEndpoint)
					return Promise.resolve(new Response(streamBody, { headers: streamHeaders }));
				return originalFetch(input, init);
			});
			const reply = await modelRuntime.streamSimple(model, context).result();
			assert.equal(reply.stopReason, "stop", reply.errorMessage);
			assertWindows(await getSubscriptionUsage({ modelRuntime, accounts, maxAgeMs: 0 }));
			assertWindows({
				accounts: await Promise.all(accounts.map((provider) => runtime.loadAccountUsage(provider, true))),
			});
			chat.press("/usage");
			chat.press("\r");
			const screen = (await chat.settled(visible)).join("\n");
			assert.match(screen, /Primary.*50% used/);
			assert.doesNotMatch(screen, /Infinity|NaN|\(\d+ (?:d|h|min|s)\)/);
			chat.press(ESCAPE);
			await vi.waitFor(async () => assert.doesNotMatch((await chat.screen()).join("\n"), /Subscription usage/));

			// Passive Codex observations are process-local. Record a real SDK stream in the CLI process before reading them.
			const preload = `${NODE_TS_SOURCE_HOOK}
				await import(${source("main.ts")});
				const { AuthStorage, ModelRuntime } = await import(${source("index.ts")});
				const fetch = globalThis.fetch;
				globalThis.fetch = async (input, init) => {
					if (String(input) === ${JSON.stringify(kimiEndpoint)}) return Response.json(${JSON.stringify(kimiPayload)});
					if (String(input) === ${JSON.stringify(responsesEndpoint)}) return new Response(${JSON.stringify(streamBody)}, { headers: ${JSON.stringify(streamHeaders)} });
					return fetch(input, init);
				};
				const runtime = await ModelRuntime.create({ credentials: AuthStorage.inMemory(${JSON.stringify(credentials)}), modelsPath: null, allowModelNetwork: false });
				const reply = await runtime.streamSimple(${JSON.stringify(model)}, ${JSON.stringify(context)}).result();
				if (reply.stopReason !== "stop") throw new Error(reply.errorMessage);`;
			const cli = spawnSyncCollect(
				[
					process.execPath,
					"--import",
					`data:text/javascript,${encodeURIComponent(preload)}`,
					"src/cli.ts",
					"usage",
					"--json",
				],
				{ cwd, env: { ATOMIC_CODING_AGENT_DIR: agentDir, ATOMIC_OFFLINE: "0" } },
			);
			assert.equal(cli.exitCode, 0, cli.stderr.toString());
			assertWindows(JSON.parse(cli.stdout.toString()));
		}
	} finally {
		fetchSpy.mockRestore();
		await chat.stop();
		removeTempDirectory(agentDir);
	}
});

test("the isolated engine finishes a turn while /usage is waiting for a provider (#6849)", async () => {
	const chat = await startMainChat("isolated");
	const waiting = Promise.withResolvers<void>();
	const serverReply = Promise.withResolvers<Response>();
	const fetcher = globalThis.fetch;
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
		if (String(input) === "https://chatgpt.com/backend-api/wham/usage") {
			waiting.resolve();
			return serverReply.promise;
		}
		return fetcher(input, init);
	});
	try {
		delete process.env.ATOMIC_OFFLINE; // The chat fixture starts in offline mode; only this request uses the stub.
		assert(chat.pair);
		await chat.pair.engine.session.modelRuntime.saveCredential(
			"openai-codex",
			{
				type: "oauth",
				access: "fixture-access",
				refresh: "fixture-refresh",
				expires: Date.now() + 3_600_000,
			},
			{ refreshCatalog: false },
		);
		chat.press("show the stream");
		chat.press("\r");
		await chat.gate.entered.promise;
		chat.press("/usage");
		chat.press("\r");
		await waiting.promise;
		const loading = (await chat.settled(/Loading usage/)).join("\n");
		assert.match(loading, /Subscription usage/);
		chat.gate.release.resolve();
		const streaming = (await chat.settled(/answer 2/)).join("\n");
		assert.match(streaming, /Loading usage/);
		chat.press(ESCAPE);
		await vi.waitFor(async () => {
			const text = (await chat.screen()).join("\n");
			assert.doesNotMatch(text, /Subscription usage/);
			assert.match(text, /answer 2/);
		});
	} finally {
		serverReply.resolve(Response.json({ rate_limit: null }));
		fetchSpy.mockRestore();
		await chat.stop();
	}
});
