import assert from "node:assert/strict";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resetCapabilitiesCache, setCapabilities, stripTerminalSequences, visibleWidth } from "@bastani/atomic-tui";
import { expect, test, vi } from "vitest";
import { getFixtureModel } from "../../../test/helpers/catalog-model-fixtures.js";
import { NODE_TS_SOURCE_HOOK } from "../../../test/helpers/node-ts-sources.js";
import {
	moduleDir,
	removeTempDirectory,
	spawnSyncCollect,
	writeFileEnsuringDir,
} from "../../../test/helpers/runtime.js";
import { temporaryAgentDir } from "../../../test/helpers/temporary-agent-dir.js";
import type { AccountUsage, SubscriptionUsageReport, UsageRow } from "../src/core/subscription-usage.js";
import type { UsageWindow } from "../src/core/subscription-usage-endpoints.js";
import { subscriptionUsageObserver } from "../src/core/subscription-usage-observations.js";
import { AssistantMessageComponent } from "../src/modes/interactive/components/assistant-message.js";
import { UsageSelector } from "../src/modes/interactive/components/usage-selector.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { getSubscriptionUsage } from "../src/subscription-usage-sdk.js";
import { CTRL_C, ESCAPE, type MainChatTerminal, startMainChat } from "./helpers/main-chat-terminal.js";

function panelText(view: UsageSelector, width = 80): string {
	return view
		.render(width)
		.slice(1, -1)
		.map((line) => stripTerminalSequences(line).trimEnd())
		.join("\n")
		.trimStart();
}

test("shows all subscription accounts without current markers or unavailable reasons (#6849)", async () => {
	vi.stubEnv("NO_COLOR", "");
	const reset = new Date("2030-01-09T13:00:00Z");
	const clock = vi.spyOn(Date, "now").mockReturnValue(reset.getTime() - (3 * 24 + 20) * 3_600_000);
	initTheme("dark");
	const load = vi.fn(
		async (provider: string): Promise<AccountUsage> => ({
			provider,
			name: "Anthropic account 2",
			current: true,
			status: "ready",
			availability: "available",
			source: "recent_response",
			reason: "needs_profile_scope",
			message: "This login lacks usage access (user:profile). Sign in to Claude again without a setup token.",
			windows: [{ label: "Weekly", usedPercent: 37, durationSeconds: 604800, resetsAt: reset.toISOString() }],
		}),
	);
	const selector = new UsageSelector({
		list: async () => [
			{
				provider: "anthropic-1",
				name: "Anthropic account 1",
				current: false,
				status: "unavailable",
				availability: "unavailable",
				reason: "needs_profile_scope",
				message: "This login lacks usage access.",
			},
			{
				provider: "anthropic-2",
				name: "Anthropic account 2",
				current: true,
				status: "loading",
			},
		],
		load,
		requestRender() {},
		close() {},
		terminalRows: () => 24,
	});
	try {
		await vi.waitFor(() => assert.match(selector.render(80).join("\n"), /37% used/));
		assert.equal(
			panelText(selector),
			"Subscription usage\n\n  Anthropic account 2 · anthropic-2\n    Weekly (7d)  ████░░░░░░░░  37% used  Resets in 3d 20h\n\n  Anthropic account 1 · anthropic-1\n    Not available\n\n  ↑↓ scroll · r refresh · esc cancel",
		);
		assert.deepEqual(load.mock.calls, [["anthropic-2", false]]);
	} finally {
		selector.dispose();
		clock.mockRestore();
		vi.unstubAllEnvs();
		initTheme("dark");
	}
});

test.each([true, false])(
	"shows where to check a ChatGPT plan when terminal links are %s (#6849)",
	async (hyperlinks) => {
		setCapabilities({ images: null, trueColor: false, hyperlinks });
		initTheme("dark");
		const view = new UsageSelector({
			list: async () => [
				{
					provider: "openai-2",
					name: "ChatGPT plan",
					current: false,
					status: "unavailable",
					availability: "unavailable",
					reason: "not_observed",
					message: "No figures reported",
					usageUrl: "https://chatgpt.com/settings/usage",
				},
			],
			load: async () => {
				throw new Error("the report was already loaded");
			},
			requestRender() {},
			close() {},
			terminalRows: () => 24,
		});
		try {
			await vi.waitFor(() => assert.match(panelText(view), /ChatGPT plan · openai-2/));
			assert.match(panelText(view), /See usage in ChatGPT: chatgpt\.com\/settings\/usage/);
			assert.doesNotMatch(panelText(view), /Not available/);
			assert.equal(
				view.render(80).join("\n").includes("\x1b]8;;https://chatgpt.com/settings/usage\x1b\\"),
				hyperlinks,
			);
		} finally {
			view.dispose();
			resetCapabilitiesCache();
		}
	},
);

test("merges logins to one Claude account and links a login that cannot read usage to Claude's usage page", async () => {
	initTheme("dark");
	const sameAccount = "a".repeat(64);
	const windows = [{ label: "Session", usedPercent: 42, durationSeconds: 18_000, resetsAt: null }];
	const rows: Record<string, AccountUsage> = {
		anthropic: {
			provider: "anthropic",
			name: "Claude (desktop)",
			current: true,
			status: "ready",
			availability: "available",
			source: "stored",
			observedAt: new Date(Date.now() - 60_000).toISOString(),
			reason: "needs_profile_scope",
			message: "This login lacks usage access.",
			windows,
			usageAccount: sameAccount,
		},
		"anthropic-2": {
			provider: "anthropic-2",
			name: "Claude (work laptop)",
			current: false,
			status: "ready",
			availability: "available",
			source: "live",
			observedAt: new Date().toISOString(),
			windows,
			usageAccount: sameAccount,
		},
		"anthropic-3": {
			provider: "anthropic-3",
			name: "Claude (setup token)",
			current: false,
			status: "unavailable",
			availability: "unavailable",
			reason: "needs_profile_scope",
			message: "This login lacks usage access.",
			usageUrl: "https://claude.ai/settings/usage",
		},
	};
	const opened: string[] = [];
	const view = new UsageSelector({
		list: async () =>
			Object.values(rows).map(({ provider, name, current }) => ({ provider, name, current, status: "loading" })),
		load: async (provider) => rows[provider]!,
		openUrl: (url) => opened.push(url),
		requestRender() {},
		close() {},
		terminalRows: () => 24,
	});
	try {
		await vi.waitFor(() => assert.match(panelText(view), /setup token/));
		const text = panelText(view);
		assert.match(
			text,
			/ {2}Claude \(work laptop\) · anthropic-2\n {4}Same account as Claude \(desktop\) · anthropic\n {4}Session \(5h\) .*42% used/,
		);
		assert.equal(text.match(/42% used/g)?.length, 1);
		assert.match(
			text,
			/ {2}Claude \(setup token\) · anthropic-3\n {4}Not available\n {4}See usage in Claude: claude\.ai\/settings\/usage/,
		);
		assert.equal(view.handleInput("m"), true);
		assert.deepEqual(opened, ["https://claude.ai/settings/usage"]);
	} finally {
		view.dispose();
	}
});

test("orders accounts by their highest usage, then current account and name, with unknowns last (#6849)", async () => {
	initTheme("dark");
	const account = (name: string, ...percents: number[]): AccountUsage => ({
		provider: name.toLowerCase(),
		name,
		current: false,
		status: "ready",
		availability: percents.length ? "available" : "unavailable",
		source: "live",
		windows: percents.map((usedPercent) => ({
			label: "Window",
			usedPercent,
			durationSeconds: null,
			resetsAt: null,
		})),
	});
	const view = new UsageSelector({
		list: async () => [
			account("Absent"),
			account("Zulu", 37),
			account("Bravo", 37),
			account("Empty", 0),
			account("Charlie", 16, 92),
			account("Yankee", 37),
		],
		currentProvider: () => "yankee",
		load: async () => {
			throw new Error("the report was already loaded");
		},
		requestRender() {},
		close() {},
		terminalRows: () => 28,
	});
	try {
		await vi.waitFor(() => assert.match(panelText(view), /Yankee · yankee/));
		expect(panelText(view).match(/^ {2}\p{L}+ · \p{L}+$/gmu)).toMatchInlineSnapshot(`
			[
			  "  Charlie · charlie",
			  "  Yankee · yankee",
			  "  Bravo · bravo",
			  "  Zulu · zulu",
			  "  Empty · empty",
			  "  Absent · absent",
			]
		`);
	} finally {
		view.dispose();
	}
});

test("renders readable 80-column usage, then refreshes and closes without color (#6849)", async () => {
	vi.stubEnv("NO_COLOR", "");
	const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2030-01-01T00:00:00Z"));
	initTheme("dark");
	const codex = { provider: "openai-codex", name: "OpenAI Codex", current: true };
	const loading = Promise.withResolvers<AccountUsage>();
	const updated = Promise.withResolvers<void>();
	const rows: UsageRow[] = [{ ...codex, status: "loading" }];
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
		await vi.waitFor(() => assert.match(selector.render(80).join("\n"), /OpenAI Codex · openai-codex/));
		loading.resolve({
			...codex,
			status: "ready",
			availability: "available",
			source: "live",
			resetCredits: 0,
			windows: [
				{ label: "Session", usedPercent: 98.25, durationSeconds: 18000, resetsAt: "2030-01-01T02:14:00Z" },
				{ label: "Weekly", usedPercent: 100, durationSeconds: 604800, resetsAt: "2030-01-04T05:00:00Z" },
				{ label: "Burst", usedPercent: 80, durationSeconds: null, resetsAt: "2030-01-01T00:03:21Z" },
			],
		});
		await vi.waitFor(() => {
			for (const width of [42, 80, 140]) {
				const lines = selector.render(width);
				assert(lines.every((line) => visibleWidth(line) <= width));
				const text = lines.join("\n");
				// Native layout resets styling between cells even in a colorless terminal.
				assert.doesNotMatch(text, /\x1b\[(?!0m)[\d;]+m/);
				assert.match(text, /98\.25% used !!/);
				assert.match(text, /100% used !!/);
				assert.match(text, /80% used !(?!!)/);
				assert.match(text, /Resets in 2h 14m/);
				assert.doesNotMatch(text, /Reset credits|Current/);
			}
		});
		expect([panelText(selector, 42), panelText(selector, 140)]).toMatchInlineSnapshot(`
			[
			  "Subscription usage

			  OpenAI Codex · openai-codex
			    Session (5h)  ███░  98.25% used !!
			    Resets in 2h 14m

			    Weekly (7d)   ████  100% used !!
			    Resets in 3d 5h

			    Burst         ███░  80% used !
			    Resets in 3m 21s

			  ↑↓ scroll · r refresh · esc cancel",
			  "Subscription usage

			  OpenAI Codex · openai-codex
			    Session (5h)  ███████████░  98.25% used !!  Resets in 2h 14m

			    Weekly (7d)   ████████████  100% used !!  Resets in 3d 5h

			    Burst         █████████░░░  80% used !  Resets in 3m 21s

			  ↑↓ scroll · r refresh · esc cancel",
			]
		`);
		selector.handleInput("r");
		await updated.promise;
		selector.handleInput(ESCAPE);
		assert.deepEqual(requests, [false, true]);
		assert.equal(closed, true);
	} finally {
		selector.dispose();
		clock.mockRestore();
		vi.unstubAllEnvs();
		initTheme("dark");
	}
});

test("highlights warning and error usage in the dark and light themes (#6849)", async () => {
	vi.stubEnv("NO_COLOR", undefined);
	vi.stubEnv("FORCE_COLOR", "3");
	vi.stubEnv("COLORTERM", "truecolor");
	initTheme("dark");
	const view = new UsageSelector({
		list: async () => [
			{
				provider: "anthropic",
				name: "Anthropic",
				current: false,
				status: "ready",
				availability: "available",
				source: "live",
				windows: [79, 80, 95, 100].map((usedPercent) => ({
					label: "Window",
					usedPercent,
					durationSeconds: null,
					resetsAt: null,
				})),
			},
		],
		load: async () => {
			throw new Error("the report was already loaded");
		},
		requestRender() {},
		close() {},
		terminalRows: () => 24,
	});
	try {
		await vi.waitFor(() => assert.match(panelText(view), /100% used/));
		const styles = (name: string) => {
			initTheme(name);
			return Array.from(
				view
					.render(80)
					.join("\n")
					.matchAll(/\x1b\[38;2;(\d+;\d+;\d+)m(█+|\d+% used)/g),
				([, rgb, text]) => `${rgb} ${text}`,
			);
		};
		expect({ dark: styles("dark"), light: styles("light") }).toMatchInlineSnapshot(`
			{
			  "dark": [
			    "255;255;0 █████████",
			    "255;255;0 80% used",
			    "204;102;102 ███████████",
			    "204;102;102 95% used",
			    "204;102;102 ████████████",
			    "204;102;102 100% used",
			  ],
			  "light": [
			    "154;115;38 █████████",
			    "154;115;38 80% used",
			    "170;85;85 ███████████",
			    "170;85;85 95% used",
			    "170;85;85 ████████████",
			    "170;85;85 100% used",
			  ],
			}
		`);
	} finally {
		view.dispose();
		vi.unstubAllEnvs();
		initTheme("dark");
	}
});

test.each([
	["weekly only", { label: "Weekly", usedPercent: 41, durationSeconds: 604800, resetsAt: null }, /Weekly \(7d\)/],
	["five hours only", { label: "Session", usedPercent: 41, durationSeconds: 18000, resetsAt: null }, /Session \(5h\)/],
	["other duration", { label: "Window", usedPercent: 41, durationSeconds: 9300, resetsAt: null }, /Window \(2h 35m\)/],
	[
		"unknown duration",
		{ label: "Provider limit", usedPercent: 41, durationSeconds: null, resetsAt: null },
		/Provider limit\s+/,
	],
	["no windows", undefined, /Not available/],
] satisfies Array<[string, UsageWindow | undefined, RegExp]>)(
	"displays %s without placeholder bars (#6849)",
	async (_case, window, label) => {
		initTheme("dark");
		const account = { provider: "openai-codex", name: "OpenAI Codex", current: true };
		const view = new UsageSelector({
			list: async () => [
				{
					...account,
					status: "ready",
					availability: window ? "available" : "unavailable",
					source: "live",
					windows: window ? [window] : [],
				},
			],
			load: async () => {
				throw new Error("the report was already loaded");
			},
			requestRender() {},
			close() {},
			terminalRows: () => 24,
		});
		try {
			await vi.waitFor(() => {
				const output = stripTerminalSequences(view.render(80).join("\n"));
				assert.match(output, label);
				assert.equal(output.match(/% used/g)?.length ?? 0, window ? 1 : 0);
			});
		} finally {
			view.dispose();
		}
	},
);

test("shows Not available without a reason (#6849)", async () => {
	initTheme("dark");
	const view = new UsageSelector({
		list: async () => [
			{
				provider: "anthropic-2",
				name: "Anthropic account 2",
				current: true,
				status: "unavailable",
				availability: "unavailable",
				reason: "needs_profile_scope",
				message: "Non-interactive report detail",
			},
		],
		load: async () => {
			throw new Error("no endpoint for this account");
		},
		requestRender() {},
		close() {},
		terminalRows: () => 24,
	});
	try {
		await vi.waitFor(() =>
			assert.equal(
				panelText(view),
				"Subscription usage\n\n  Anthropic account 2 · anthropic-2\n    Not available\n\n  ↑↓ scroll · r refresh · esc cancel",
			),
		);
	} finally {
		view.dispose();
	}
});

test("arrow keys scroll only overflowing account usage (#6849)", async () => {
	initTheme("dark");
	let terminalRows = 24;
	let scrollbar: "hidden" | "always" = "hidden";
	const view = new UsageSelector({
		list: async () => [
			{
				provider: "anthropic",
				name: "Anthropic",
				current: true,
				status: "ready",
				availability: "available",
				source: "live",
				windows: ["First", "Second", "Third"].map((label) => ({
					label,
					usedPercent: 50,
					durationSeconds: null,
					resetsAt: null,
				})),
			},
		],
		load: async () => {
			throw new Error("the report was already loaded");
		},
		requestRender() {},
		close() {},
		terminalRows: () => terminalRows,
		scrollbar: () => scrollbar,
	});
	try {
		await vi.waitFor(() => assert.match(panelText(view), /Third/));
		const fit = panelText(view);
		assert.equal(fit.split("\n").at(-1), "  ↑↓ scroll · r refresh · esc cancel");
		for (const key of ["\x1b[A", "\x1b[B", "\x1b[5~", "\x1b[6~", "\x1b[H", "\x1b[F"]) {
			view.handleInput(key);
			assert.equal(panelText(view), fit);
		}
		terminalRows = 14;
		const top = panelText(view);
		assert.equal(top.split("\n").at(-1), "  ↑↓ scroll · r refresh · esc cancel");
		assert.doesNotMatch(top, /Third/);
		view.handleInput("\x1b[B");
		assert.match(panelText(view), /Third/);
		view.handleInput("\x1b[A");
		assert.equal(panelText(view), top);
		scrollbar = "always";
		assert.deepEqual(panelText(view).split("\n"), [
			"Subscription usage",
			"",
			`${"  Anthropic · anthropic".padEnd(77)}┃`,
			`${"    First   ██████░░░░░░  50% used  Reset time not reported".padEnd(77)}┃`,
			"┃".padStart(78),
			`${"    Second  ██████░░░░░░  50% used  Reset time not reported".padEnd(77)}┃`,
			"│".padStart(78),
			"",
			"  ↑↓ scroll · r refresh · esc cancel",
		]);
	} finally {
		view.dispose();
	}
});

test("the Fullscreen scrollbar setting controls the transcript and the usage panel (#6849)", async () => {
	const chat = await startMainChat("in-process");
	try {
		await chat.mode.session.modelRuntime.saveCredential(
			"anthropic",
			{
				type: "oauth",
				access: "fixture-access",
				refresh: "fixture-refresh",
				expires: Date.now() + 3_600_000,
			},
			{ refreshCatalog: false },
		);
		for (const mode of ["always", "hidden"] as const) {
			chat.press("/settings");
			chat.press("\r");
			await chat.settled(/Settings/);
			chat.press("Fullscreen scrollbar");
			await chat.settled(/Fullscreen scrollbar/);
			chat.press("\r");
			await vi.waitFor(() => assert.equal(chat.mode.transcriptScrollView?.scrollbar, mode));
			chat.press(ESCAPE);
			chat.press(ESCAPE);
			await vi.waitFor(async () => assert.doesNotMatch((await chat.screen()).join("\n"), /^\s*Settings\s*$/m));
			chat.press("/usage");
			chat.press("\r");
			const lines = await chat.settled(/Anthropic · anthropic/);
			const account = lines.find((line) => line.includes("Anthropic · anthropic"));
			assert.ok(account);
			assert.equal(account.endsWith("┃"), mode === "always");
			chat.press(ESCAPE);
			await vi.waitFor(async () => assert.doesNotMatch((await chat.screen()).join("\n"), /Subscription usage/));
		}
	} finally {
		await chat.stop();
	}
});

async function addUsageAccounts(chat: MainChatTerminal, names: string[]): Promise<void> {
	const runtime = chat.mode.session.modelRuntime;
	for (const name of names) {
		const provider = `usage-${name.toLowerCase()}`;
		runtime.registerProvider(provider, { aliasOf: "openai", name });
		await runtime.saveCredential(
			provider,
			{
				type: "oauth",
				access: `fixture-${name}`,
				refresh: "fixture-refresh",
				expires: Date.now() + 3_600_000,
			},
			{ refreshCatalog: false },
		);
	}
	await runtime.whenRegistrationRefreshesSettled();
}

test("the mouse wheel leaves the subscription usage scroll position unchanged (#6849)", async () => {
	const chat = await startMainChat("in-process", { settings: { fullscreenScrollbar: "always" } });
	try {
		await addUsageAccounts(chat, ["Alpha", "Bravo", "Charlie", "Delta"]);
		chat.terminal.resize(80, 14);
		chat.press("/usage");
		chat.press("\r");
		const top = await chat.settled(/Alpha · usage-alpha/);
		assert.doesNotMatch(top.join("\n"), /Delta · usage-delta/);
		const panel = (lines: string[]) =>
			lines.slice(
				lines.findIndex((line) => line.includes("Subscription usage")),
				lines.findIndex((line) => line.includes("r refresh · esc cancel")) + 1,
			);
		const accountRow = top.findIndex((line) => line.includes("Alpha · usage-alpha"));
		chat.press(`\x1b[<65;4;${accountRow + 1}M`);
		assert.deepEqual(panel(await chat.settled()), panel(top));
	} finally {
		await chat.stop();
	}
});

test("usage opens at the top and scrolls by a page or jumps with keyboard shortcuts (#6849)", async () => {
	const chat = await startMainChat("in-process");
	try {
		await addUsageAccounts(chat, ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot"]);
		chat.terminal.resize(80, 14);
		const open = () => {
			chat.press("/usage");
			chat.press("\r");
		};
		const shows = async (accounts: string[]) => {
			await vi.waitFor(async () => {
				const visible = (await chat.screen()).flatMap((line) => /^\s*(\w+) · usage-\w+/.exec(line)?.[1] ?? []);
				assert.deepEqual(visible, accounts);
			});
		};
		open();
		await shows(["Alpha", "Bravo"]);
		chat.press("\x1b[6~"); // PageDown: five panel rows, not one line or the whole list.
		await shows(["Charlie", "Delta"]);
		chat.press("\x1b[5~");
		await shows(["Alpha", "Bravo"]);
		chat.press("\x1b[F");
		await shows(["Echo", "Foxtrot"]);
		chat.press("\x1b[H");
		await shows(["Alpha", "Bravo"]);
		chat.press("\x1b[F");
		await shows(["Echo", "Foxtrot"]);
		chat.press(ESCAPE);
		await vi.waitFor(async () => assert.doesNotMatch((await chat.screen()).join("\n"), /Subscription usage/));
		open();
		await shows(["Alpha", "Bravo"]);
	} finally {
		await chat.stop();
	}
});

test("Ctrl+C closes usage without interrupting an active reply (#6849)", async () => {
	const chat = await startMainChat("in-process");
	try {
		chat.press("Keep working");
		chat.press("\r");
		await chat.gate.entered.promise;
		chat.press("/usage");
		chat.press("\r");
		await chat.settled(/Subscription usage/);
		chat.press(CTRL_C);
		await vi.waitFor(async () => assert.doesNotMatch((await chat.screen()).join("\n"), /Subscription usage/));
		assert.equal(chat.mode.session.isStreaming, true);
		chat.gate.release.resolve();
		await chat.settled(/answer 2/);
	} finally {
		await chat.stop();
	}
});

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
	const agentDir = temporaryAgentDir(process.env.ATOMIC_TEST_RUN_DIR);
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
					assert.equal(account.availability, "available");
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
			for (const [selected, figures] of [
				[model, /Primary.*50% used/],
				[getFixtureModel("kimi-coding", "kimi-for-coding"), visible],
			] as const) {
				await engine.session.setModel(selected);
				chat.press("/usage");
				chat.press("\r");
				const screen = (await chat.settled(figures)).join("\n");
				assert.doesNotMatch(screen, /Infinity|NaN|\(\d+ (?:d|h|min|s)\)/);
				chat.press(ESCAPE);
				await vi.waitFor(async () => assert.doesNotMatch((await chat.screen()).join("\n"), /Subscription usage/));
			}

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

test("fills an open /usage panel when headers arrive without making a new provider check (#6849)", async () => {
	const chat = await startMainChat("isolated");
	assert(chat.pair);
	const { engine } = chat.pair;
	const fetch = globalThis.fetch;
	const usageRequests = vi.fn();
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
		if (String(input) !== "https://api.anthropic.com/api/oauth/usage") return fetch(input, init);
		usageRequests();
		return Promise.resolve(new Response(null, { status: 403 }));
	});
	try {
		delete process.env.ATOMIC_OFFLINE;
		const model = getFixtureModel("anthropic", "claude-sonnet-4-6");
		const access = "observed-claude-credential";
		await engine.session.modelRuntime.saveCredential(
			"anthropic",
			{
				type: "oauth",
				access,
				refresh: "fixture-refresh",
				expires: Date.now() + 3_600_000,
				scopes: ["user:inference"],
			},
			{ refreshCatalog: false },
		);
		await engine.session.modelRuntime.saveCredential(
			"anthropic-api",
			{ type: "api_key", key: "fixture-key" },
			{ refreshCatalog: false },
		);
		chat.press("/usage");
		chat.press("\r");
		assert.doesNotMatch(
			(await chat.settled(/Not available/)).join("\n"),
			/% used|setup token|user:profile|anthropic-api/,
		);
		subscriptionUsageObserver(model, { apiKey: access })?.headers({
			"anthropic-ratelimit-unified-7d-utilization": "0.37",
		});
		const screen = (await chat.settled(/37% used/)).join("\n");
		assert.doesNotMatch(screen, /Not available|recent response|setup token|user:profile/);
		assert.equal(usageRequests.mock.calls.length, 0);
	} finally {
		fetchSpy.mockRestore();
		await chat.stop();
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
		const session = chat.pair.engine.session;
		const streamingModel = session.model;
		assert(streamingModel);
		chat.press("show the stream");
		chat.press("\r");
		await chat.gate.entered.promise;
		await session.setModel(getFixtureModel("openai-codex", "gpt-6.2-sol"));
		chat.press("/usage");
		chat.press("\r");
		await waiting.promise;
		const loading = (await chat.settled(/OpenAI Codex · openai-codex/)).join("\n");
		assert.match(loading, /Subscription usage/);
		await session.setModel(streamingModel);
		chat.gate.release.resolve();
		const streaming = (await chat.settled(/answer 2/)).join("\n");
		assert.match(streaming, /OpenAI Codex · openai-codex/);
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

test("/usage shows GitHub Copilot, Kimi, and Z.AI quota for tokens saved through API-key login", async () => {
	const chat = await startMainChat("isolated");
	assert(chat.pair);
	const fetcher = globalThis.fetch;
	const seen: Array<[string, string | null]> = [];
	const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
		const url = String(input);
		if (url === "https://api.github.com/copilot_internal/user") {
			seen.push([url, new Headers(init?.headers).get("authorization")]);
			return Promise.resolve(
				Response.json({
					quota_snapshots: {
						premium_interactions: { percent_remaining: 40 },
						completions: { unlimited: true },
					},
					quota_reset_date_utc: "2030-05-01T00:00:00Z",
				}),
			);
		}
		if (url === "https://api.kimi.com/coding/v1/usages") {
			seen.push([url, new Headers(init?.headers).get("authorization")]);
			return Promise.resolve(
				Response.json({
					user: { membership: { level: "LEVEL_INTERMEDIATE" } },
					usage: { used: "25", limit: "100", resetTime: "2030-05-08T00:00:00Z" },
					limits: [
						{
							window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
							detail: { used: "12", limit: "100", resetTime: "2030-05-01T05:00:00Z" },
						},
					],
				}),
			);
		}
		if (url === "https://api.z.ai/api/monitor/usage/quota/limit") {
			seen.push([url, new Headers(init?.headers).get("authorization")]);
			return Promise.resolve(
				Response.json({
					code: 200,
					success: true,
					data: {
						level: "pro",
						limits: [{ type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 18, nextResetTime: 1893456000000 }],
					},
				}),
			);
		}
		return fetcher(input, init);
	});
	try {
		delete process.env.ATOMIC_OFFLINE;
		await chat.pair.engine.session.modelRuntime.saveCredential(
			"github-copilot",
			{ type: "api_key", key: "github_pat_overlay_private" },
			{ refreshCatalog: false },
		);
		await chat.pair.engine.session.modelRuntime.saveCredential(
			"kimi-coding",
			{ type: "api_key", key: "sk-kimi-overlay-private" },
			{ refreshCatalog: false },
		);
		await chat.pair.engine.session.modelRuntime.saveCredential(
			"zai",
			{ type: "api_key", key: "zai-overlay-private" },
			{ refreshCatalog: false },
		);
		chat.press("/usage");
		chat.press("\r");
		const screen = (await chat.settled(/18% used/)).join("\n");
		assert.match(screen, /GitHub Copilot · github-copilot/);
		assert.match(screen, /Premium requests.*60% used/);
		assert.match(screen, /Kimi For Coding · kimi-coding/);
		assert.match(screen, /Weekly \(7d\).*25% used/);
		assert.match(screen, /Z\.AI · zai/);
		assert.match(screen, /Session \(5h\).*18% used/);
		assert.doesNotMatch(screen, /github_pat_overlay_private|sk-kimi-overlay-private|zai-overlay-private/);
		assert.deepEqual(
			seen.sort((a, b) => a[0].localeCompare(b[0])),
			[
				["https://api.github.com/copilot_internal/user", "Bearer github_pat_overlay_private"],
				["https://api.kimi.com/coding/v1/usages", "Bearer sk-kimi-overlay-private"],
				["https://api.z.ai/api/monitor/usage/quota/limit", "zai-overlay-private"],
			],
		);
	} finally {
		fetchSpy.mockRestore();
		await chat.stop();
	}
});

test("UsageSelector prioritizes limit-reached accounts above >100% windows, opens Manage usage on m, and clears on confirmed observation", async () => {
	vi.stubEnv("NO_COLOR", "");
	setCapabilities({ images: null, trueColor: false, hyperlinks: true });
	initTheme("dark");
	const opened: string[] = [];
	const t1 = "2030-01-01T00:00:01.000Z";
	const t2 = "2030-01-01T00:00:02.000Z";
	let pollState: AccountUsage = {
		provider: "openai",
		name: "OpenAI",
		current: false,
		status: "ready",
		availability: "available",
		source: "last_request",
		observedAt: t1,
		windows: [],
		limitReached: {
			code: "subscription_sharing_usage_limit_exceeded",
			actionLabel: "Manage usage",
			actionUrl: "https://chatgpt.com/settings/usage",
		},
		usageUrl: "https://chatgpt.com/settings/usage",
	};
	const view = new UsageSelector({
		list: async () => [
			{
				provider: "other",
				name: "Overage",
				current: false,
				status: "ready",
				availability: "available",
				source: "live",
				windows: [{ label: "Weekly", usedPercent: 110, durationSeconds: 604800, resetsAt: null }],
			},
			pollState,
		],
		load: async () => {
			throw new Error("already loaded");
		},
		observed: async () => [pollState],
		openUrl: (url) => opened.push(url),
		requestRender() {},
		close() {},
		terminalRows: () => 28,
	});
	try {
		await vi.waitFor(() => assert.match(panelText(view), /Usage limit reached/));
		const rendered = panelText(view);
		assert.ok(rendered.indexOf("OpenAI · openai") < rendered.indexOf("Overage · other"));
		assert.match(rendered, /Usage limit reached !!/);
		assert.match(rendered, /Manage usage: chatgpt\.com\/settings\/usage/);
		assert.match(rendered, /m manage usage/);
		assert.equal(view.render(80).join("\n").includes("\x1b]8;;https://chatgpt.com/settings/usage\x1b\\"), true);
		assert.equal(view.handleInput("m"), true);
		assert.deepEqual(opened, ["https://chatgpt.com/settings/usage"]);

		// Confirmed clear with newer observedAt clears the limit cleanly.
		pollState = {
			provider: "openai",
			name: "OpenAI",
			current: false,
			status: "unavailable",
			availability: "unavailable",
			reason: "not_observed",
			observedAt: t2,
			message: "See usage in ChatGPT: https://chatgpt.com/settings/usage",
			usageUrl: "https://chatgpt.com/settings/usage",
		};
		await vi.waitFor(() => assert.match(panelText(view), /See usage in ChatGPT/), { timeout: 3_000 });
		assert.doesNotMatch(panelText(view), /Usage limit reached/);
	} finally {
		view.dispose();
		resetCapabilitiesCache();
		vi.unstubAllEnvs();
		initTheme("dark");
	}
});

test("UsageSelector hides Manage usage shortcut for workplace-only limits and AssistantMessageComponent shows compact ChatGPT limit card", async () => {
	setCapabilities({ images: null, trueColor: false, hyperlinks: true });
	initTheme("dark");
	const opened: string[] = [];
	const view = new UsageSelector({
		list: async () => [
			{
				provider: "openai",
				name: "OpenAI",
				current: true,
				status: "ready",
				availability: "available",
				source: "last_request",
				observedAt: "2030-01-01T00:00:01.000Z",
				windows: [],
				limitReached: {
					code: "subscription_sharing_workplace_individual_usage_limit_exceeded",
				},
			},
		],
		load: async () => {
			throw new Error("already loaded");
		},
		openUrl: (url) => opened.push(url),
		requestRender() {},
		close() {},
		terminalRows: () => 24,
	});
	try {
		await vi.waitFor(() => assert.match(panelText(view), /Usage limit reached/));
		const text = panelText(view);
		assert.match(text, /workspace\s+admin/i);
		assert.doesNotMatch(text, /m manage usage/);
		assert.doesNotMatch(text, /chatgpt\.com\/settings\/usage/);
		assert.equal(view.handleInput("m"), false);
		assert.deepEqual(opened, []);

		const personalCard = new AssistantMessageComponent({
			role: "assistant",
			api: "openai-responses",
			provider: "openai",
			model: "gpt-5",
			content: [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }],
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: "429 limit hit",
			diagnostics: [
				{
					type: "provider_response_failure",
					timestamp: Date.now(),
					details: { status: 429, errorCode: "subscription_sharing_usage_limit_exceeded" },
				},
			],
			timestamp: Date.now(),
		});
		const cardText = stripTerminalSequences(personalCard.render(100).join("\n"));
		assert.match(cardText, /ChatGPT · Usage limit reached/);
		assert.match(cardText, /Manage usage: chatgpt\.com\/settings\/usage/);
		assert.equal(
			personalCard.render(100).join("\n").includes("\x1b]8;;https://chatgpt.com/settings/usage\x1b\\"),
			true,
		);

		const unrelatedCard = new AssistantMessageComponent({
			role: "assistant",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-6",
			content: [],
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: "subscription_sharing_usage_limit_exceeded quoted by another provider",
			timestamp: Date.now(),
		});
		assert.doesNotMatch(
			stripTerminalSequences(unrelatedCard.render(100).join("\n")),
			/ChatGPT · Usage limit reached/,
		);
	} finally {
		view.dispose();
		resetCapabilitiesCache();
	}
});

test("UsageSelector renders unlimited Copilot windows and fallback details instead of Not available, preserves strict sort order, and resists stale polls on refresh", async () => {
	vi.stubEnv("NO_COLOR", "");
	initTheme("dark");
	const t1 = "2030-01-01T00:00:01.000Z";
	const t2 = "2030-01-01T00:00:02.000Z";
	const copilotName = "GitHub Copilot";
	let loadedRefresh = false;
	const view = new UsageSelector({
		list: async () => [
			{
				provider: "unavailable-acct",
				name: "Unavailable",
				current: false,
				status: "unavailable",
				availability: "unavailable",
				reason: "no_subscription",
				message: "None",
			},
			{
				provider: "github-copilot",
				name: copilotName,
				current: true,
				status: "ready",
				availability: "available",
				source: "live",
				observedAt: t1,
				windows: [],
				unlimitedWindows: ["\x1b[31mPremium requests", "Chat", "Chat", "Completions", "   "],
			},
			{
				provider: "openrouter",
				name: "OpenRouter",
				current: false,
				status: "ready",
				availability: "available",
				source: "live",
				observedAt: t1,
				windows: [],
				creditCap: { remaining: 12.5 },
			},
			{
				provider: "bad-rate",
				name: "Malformed Rate",
				current: false,
				status: "ready",
				availability: "available",
				source: "live",
				observedAt: t1,
				windows: [],
				rateLimits: [{ kind: "requests", limit: 100, resetsAt: "not-a-date" }, { kind: "tokens" }],
				plan: "\x1b[31m",
			},
			{
				provider: "metered",
				name: "Metered",
				current: false,
				status: "ready",
				availability: "available",
				source: "live",
				observedAt: t1,
				windows: [{ label: "Session", usedPercent: 0, durationSeconds: 18000, resetsAt: null }],
			},
		],
		load: async (provider, refresh) => {
			if (refresh) loadedRefresh = true;
			return {
				provider,
				name: copilotName,
				current: true,
				status: "unavailable",
				availability: "unavailable",
				reason: "sign_in_again",
				message: "Sign in again",
			};
		},
		observed: async () => [
			{
				provider: "github-copilot",
				name: "GitHub Copilot Renamed",
				current: true,
				status: "ready",
				availability: "available",
				source: "stored",
				observedAt: t2,
				windows: [],
				unlimitedWindows: ["Premium requests", "Chat", "Completions"],
			},
		],
		requestRender() {},
		close() {},
		terminalRows: () => 40,
	});
	try {
		await vi.waitFor(() => assert.match(panelText(view), /Premium requests\s+Unlimited/));
		const rendered = panelText(view, 80);
		assert.match(rendered, /Premium requests\s+Unlimited/);
		assert.match(rendered, /Chat\s+Unlimited/);
		assert.match(rendered, /Completions\s+Unlimited/);
		assert.match(rendered, /Credit cap: \$12\.50 left/);
		assert.match(rendered, /Requests: 100 limit · Reset time not reported/);
		assert.doesNotMatch(rendered, /undefined limit|Plan:\s*$/m);
		assert.ok(rendered.indexOf("Metered · metered") < rendered.indexOf("GitHub Copilot"));
		assert.ok(rendered.indexOf("GitHub Copilot") < rendered.indexOf("OpenRouter · openrouter"));
		assert.ok(rendered.indexOf("OpenRouter · openrouter") < rendered.indexOf("Unavailable · unavailable-acct"));
		for (const width of [20, 42, 80]) {
			assert.ok(view.render(width).every((line) => visibleWidth(line) <= width));
		}
		// Name-only updates at newer observedAt trigger re-render
		await vi.waitFor(() => assert.match(panelText(view), /GitHub Copilot Renamed/), { timeout: 3_000 });
		assert.equal(loadedRefresh, false);
	} finally {
		view.dispose();
		vi.unstubAllEnvs();
		initTheme("dark");
	}
});

test("UsageSelector explicit refresh is never dropped by a concurrent stale poll and equal-timestamp poll never resurrects a cleared limit", async () => {
	initTheme("dark");
	const t1 = "2030-01-01T00:00:01.000Z";
	let mode: "limit" | "clear" = "limit";
	let pollCalls = 0;
	const refreshGate = Promise.withResolvers<void>();
	const view = new UsageSelector({
		list: async () => [{ provider: "openai", name: "OpenAI", current: true, status: "loading" }],
		load: async (_provider, refresh) => {
			if (refresh) {
				await refreshGate.promise;
				return {
					provider: "openai",
					name: "OpenAI",
					current: true,
					status: "unavailable",
					availability: "unavailable",
					reason: "not_observed",
					observedAt: t1,
					message: "See usage in ChatGPT: https://chatgpt.com/settings/usage",
					usageUrl: "https://chatgpt.com/settings/usage",
				};
			}
			return {
				provider: "openai",
				name: "OpenAI",
				current: true,
				status: "ready",
				availability: "available",
				source: "last_request",
				observedAt: t1,
				windows: [],
				limitReached: {
					code: "subscription_sharing_usage_limit_exceeded",
					actionLabel: "Manage usage",
					actionUrl: "https://chatgpt.com/settings/usage",
				},
				usageUrl: "https://chatgpt.com/settings/usage",
			};
		},
		observed: async () => {
			pollCalls++;
			if (mode === "limit") {
				return [
					{
						provider: "openai",
						name: "OpenAI",
						current: true,
						status: "ready",
						availability: "available",
						source: "stored",
						observedAt: t1,
						windows: [],
						limitReached: {
							code: "subscription_sharing_usage_limit_exceeded",
							actionLabel: "Manage usage",
							actionUrl: "https://chatgpt.com/settings/usage",
						},
						usageUrl: "https://chatgpt.com/settings/usage",
					},
				];
			}
			return [];
		},
		requestRender() {},
		close() {},
		terminalRows: () => 24,
	});
	try {
		await vi.waitFor(() => assert.match(panelText(view), /Usage limit reached/));
		view.handleInput("r");
		refreshGate.resolve();
		await vi.waitFor(() => assert.match(panelText(view), /See usage in ChatGPT/));
		const pollsBefore = pollCalls;
		await vi.waitFor(() => assert.ok(pollCalls > pollsBefore), { timeout: 3_000 });
		assert.doesNotMatch(panelText(view), /Usage limit reached/);
		mode = "clear";
	} finally {
		view.dispose();
	}
});
