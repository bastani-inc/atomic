import assert from "node:assert/strict";
import type { ExtensionAPI, ExtensionCommandContext } from "@bastani/atomic";
import { test, vi } from "vitest";

const HOSTILE = "evil\u001b]52;c;aGVsbG8=\u0007\u009b2J\u202equery";
const UNSAFE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u;

vi.mock("../../packages/web-access/web-search-config.js", async (actual) => ({
	...(await actual<object>()),
	loadConfigForExtensionInit: async () => ({}),
}));
vi.mock("../../packages/web-access/web-search-features.js", () => ({ registerWebSearchFeatures() {} }));
vi.mock("../../packages/web-access/storage.js", async (actual) => ({
	...(await actual<object>()),
	createResultStorage: () => ({
		deleteResult() {},
		getAllResults: () => [
			{
				id: "search1",
				type: "search",
				timestamp: Date.now(),
				queries: [{ query: HOSTILE, answer: "", results: [], error: null }],
			},
			{
				id: "fetch01",
				type: "fetch",
				timestamp: Date.now(),
				urls: [{ url: `https://example.test/${HOSTILE}`, title: "", content: "", error: `HTTP 500: ${HOSTILE}` }],
			},
		],
	}),
}));

const { default: webAccessCommands } = await vi.importActual<{ default: (atomic: ExtensionAPI) => Promise<void> }>(
	"../../packages/web-access/index-heavy.js",
);

test("/search shows stored queries, URLs and fetch errors without their terminal sequences (#4889)", async () => {
	type CommandOptions = Parameters<ExtensionAPI["registerCommand"]>[1];
	const commands = new Map<string, CommandOptions>();
	await webAccessCommands({
		registerCommand: (name: string, options: CommandOptions) => {
			commands.set(name, options);
		},
		registerMessageRenderer: () => {},
		sendMessage: () => {},
	} as unknown as ExtensionAPI);
	const search = commands.get("search");
	assert.ok(search);
	const shown: string[] = [];
	for (const pick of [0, 1]) {
		const ctx = {
			ui: {
				select: async (title: string, options: string[]) => {
					shown.push(title, ...options);
					return title === "Stored Search Results" ? options[pick] : "View details";
				},
				notify: (message: string) => {
					shown.push(message);
				},
			},
		} as unknown as ExtensionCommandContext;
		await search.handler("", ctx);
	}
	const text = shown.join("\n");
	assert.doesNotMatch(text, UNSAFE, JSON.stringify(text));
	assert.ok(text.includes('"evil<U+202E>query" (1 queries)'), text);
	assert.ok(text.includes('- "evil<U+202E>query" (0 results)'), text);
	assert.ok(text.includes("(HTTP 500: evil<U+202E>query)"), text);
});
