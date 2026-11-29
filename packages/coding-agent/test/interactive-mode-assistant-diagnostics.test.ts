import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@bastani/atomic-ai";
import { Container, Text } from "@bastani/atomic-tui";
import { describe, expect, test } from "vitest";
import { type FileEntry, type SessionEntry, SessionManager } from "../src/core/session-manager.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const message: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "survived" }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "claude-fable-5-1",
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: 1,
	diagnostics: [
		{
			type: "anthropic_input_transformations",
			timestamp: 1,
			details: {
				droppedBlockCount: 1,
				reasons: ["prefix_binding_mismatch"],
				paths: ["messages.2.content.0"],
			},
		},
	],
};

describe("InteractiveMode assistant diagnostics", () => {
	test("shows Anthropic thinking drops when cache miss notices are enabled", () => {
		const maybeShowAssistantDiagnostics = Reflect.get(InteractiveMode.prototype, "maybeShowAssistantDiagnostics") as (
			this: {
				chatContainer: Container;
				settingsManager: { getShowCacheMissNotices(): boolean };
				sessionManager: { getBranch(): SessionEntry[] };
			},
			message: AssistantMessage,
		) => void;

		initTheme("dark");
		const enabled = {
			chatContainer: new Container(),
			settingsManager: { getShowCacheMissNotices: () => true },
			sessionManager: { getBranch: (): SessionEntry[] => [] },
		};
		maybeShowAssistantDiagnostics.call(enabled, message);
		const output = stripAnsi(enabled.chatContainer.render(120).join("\n"));
		expect(output).toContain("Anthropic dropped 1 thinking block (details in session)");
		expect(output).not.toContain("prefix_binding_mismatch");
		expect(output).not.toContain("messages.2.content.0");
		expect(output.match(/Anthropic dropped/g)).toHaveLength(1);
		expect(enabled.chatContainer.children).toHaveLength(2);

		const disabled = {
			chatContainer: new Container(),
			settingsManager: { getShowCacheMissNotices: () => false },
			sessionManager: { getBranch: (): SessionEntry[] => [] },
		};
		maybeShowAssistantDiagnostics.call(disabled, message);
		expect(disabled.chatContainer.children).toHaveLength(0);
	});

	test("redraw puts each notice after its own saved reply occurrence (#5681)", () => {
		initTheme("dark");
		const chatContainer = new Container();
		const entry: SessionEntry = {
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: new Date(1).toISOString(),
			message: { ...message, usage: { ...message.usage, input: 30_000 } },
		};
		const warm: SessionEntry = {
			type: "usage",
			id: "warm",
			parentId: "m1",
			timestamp: entry.timestamp,
			kind: "cache_warm",
			provider: "anthropic",
			model: message.model,
			usage: { ...message.usage, cacheRead: 30_000 },
		};
		const between: SessionEntry = {
			type: "message",
			id: "u",
			parentId: "m2",
			timestamp: entry.timestamp,
			message: { role: "user", content: "between", timestamp: 2 },
		};
		const mode = {
			resetTranscriptSelection: vi.fn(),
			pendingTools: new Map(),
			deferredRenderedUserInputs: [],
			deferredRenderedUserInputComponents: new Map(),
			footer: { invalidate: () => undefined },
			updateEditorBorderColor: () => undefined,
			chatContainer,
			settingsManager: { getShowCacheMissNotices: () => true },
			sessionManager: {
				getEntry: (id: string): SessionEntry | undefined => (id === entry.id ? entry : undefined),
				getHistoryWarning: () => undefined,
			},
			session: { modelRuntime: { getModel: () => undefined } },
			ui: { requestRender: () => undefined },
			addRenderedChatEntry: ({ kind }: { kind: string }) => {
				const row = new Text(kind, 0, 0);
				chatContainer.addChild(row);
				return row;
			},
			renderDeferredUserInput: () => undefined,
		};
		const renderSessionEntries = Reflect.get(InteractiveMode.prototype, "renderSessionEntries") as (
			this: typeof mode,
			entries: SessionEntry[],
		) => void;

		const entries = [entry, warm, { ...entry, id: "m2", parentId: "warm" }, between];
		renderSessionEntries.call(mode, entries);
		const output = () =>
			chatContainer
				.render(180)
				.map((line) => stripAnsi(line).trim())
				.filter(Boolean);
		assert.deepEqual(output(), [
			"assistant",
			"Anthropic dropped 1 thinking block (details in session)",
			"assistant",
			"Prompt cache miss: 30,000 tokens re-billed (cost unknown)",
			"user",
		]);
		// The same saved reply reference twice in-process still owns only one cache notice, at its last miss.
		chatContainer.clear();
		renderSessionEntries.call(mode, [warm, entry, between, { ...entry, id: "m2" }]);
		assert.deepEqual(output(), [
			"assistant",
			"Anthropic dropped 1 thinking block (details in session)",
			"user",
			"assistant",
			"Prompt cache miss: 30,000 tokens re-billed (cost unknown)",
		]);
		// A summary can hide the preceding reply without resetting the provider's cumulative drop count.
		chatContainer.clear();
		const boundary: SessionEntry = {
			type: "compaction",
			id: "c",
			parentId: entry.id,
			timestamp: entry.timestamp,
			summary: "older turn",
			firstKeptEntryId: null,
			tokensBefore: 30_000,
		};
		renderSessionEntries.call(mode, [boundary, { ...entry, id: "after", parentId: boundary.id }]);
		assert.deepEqual(output(), ["assistant"]);
		mode.settingsManager.getShowCacheMissNotices = () => false;
		chatContainer.clear();
		renderSessionEntries.call(mode, entries);
		assert.deepEqual(output(), ["assistant", "assistant", "user"]);
	});
	test("shows a saved reply's service tier warning once when the session is rebuilt (#3529)", () => {
		initTheme("dark");
		const warning = "ultrafast isn't available for gpt-5.6-sol on this account; ran at default";
		const chatContainer = new Container();
		const entry: SessionEntry = {
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: new Date(1).toISOString(),
			message: {
				...message,
				diagnostics: [
					{ type: "service_tier_unavailable", timestamp: 1, details: { severity: "warning", message: warning } },
				],
			},
		};
		const mode = {
			resetTranscriptSelection: vi.fn(),
			pendingTools: new Map(),
			deferredRenderedUserInputs: [],
			deferredRenderedUserInputComponents: new Map(),
			footer: { invalidate: () => undefined },
			updateEditorBorderColor: () => undefined,
			chatContainer,
			settingsManager: { getShowCacheMissNotices: () => false },
			session: { modelRuntime: { getModel: () => undefined } },
			ui: { requestRender: () => undefined },
			addRenderedChatEntry: () => new Text("assistant response", 0, 0),
			renderDeferredUserInput: () => undefined,
		};
		const renderSessionEntries = Reflect.get(InteractiveMode.prototype, "renderSessionEntries") as (
			this: typeof mode,
			entries: SessionEntry[],
		) => void;

		renderSessionEntries.call(mode, [entry]);
		const output = stripAnsi(chatContainer.render(120).join("\n"));
		assert.equal(output.split(`Warning: ${warning}`).length - 1, 1);
	});

	test("does not repeat a thinking-drop notice after compaction in a tail-resumed session with a broken link (#6878)", async () => {
		initTheme("dark");
		const directory = await mkdtemp(join(tmpdir(), "atomic-thinking-drop-"));
		let manager: SessionManager | undefined;
		try {
			const file = join(directory, "session.jsonl");
			const timestamp = new Date(1).toISOString();
			const rows: FileEntry[] = [
				{ type: "session", version: 4, id: "drops", cwd: directory, createdAt: timestamp },
				{
					type: "message",
					id: "archived",
					parentId: null,
					timestamp,
					message: { role: "user", content: "archived prompt", timestamp: 1 },
				},
				{
					type: "compaction",
					id: "older-summary",
					parentId: "archived",
					timestamp,
					summary: "older context",
					firstKeptEntryId: null,
					tokensBefore: 100,
					details: { strategy: "verbatim-lines", backend: "summary" },
				},
				{ type: "message", id: "previous", parentId: "older-summary", timestamp, message },
				{
					type: "message",
					id: "broken",
					parentId: "broken",
					timestamp,
					message: { role: "user", content: "prompt with a broken parent", timestamp: 2 },
				},
			];
			await writeFile(file, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
			manager = await SessionManager.open(file, directory, undefined, { history: "tail" });
			assert.equal(manager.hasFullHistory(), false);
			assert.ok(manager.getHistoryWarning());
			await manager.appendCompaction(
				"new summary",
				null,
				100,
				{
					strategy: "verbatim-lines",
					promptVersion: 7,
					parameters: { query: "test" },
					stats: {
						linesBefore: 1,
						linesDeleted: 1,
						linesKept: 0,
						rangeCount: 0,
						tokensBefore: 100,
						tokensAfter: 2,
						percentReduction: 98,
					},
					form: "cleared",
				},
				undefined,
				"broken",
			);
			await manager.appendMessage({ ...message, timestamp: 3 });

			const chatContainer = new Container();
			const mode = {
				resetTranscriptSelection: () => undefined,
				pendingTools: new Map(),
				deferredRenderedUserInputs: [],
				deferredRenderedUserInputComponents: new Map(),
				chatContainer,
				settingsManager: { getShowCacheMissNotices: () => true },
				sessionManager: manager,
				session: { modelRuntime: { getModel: () => undefined } },
				ui: { requestRender: () => undefined },
				addRenderedChatEntry: ({ kind }: { kind: string }) => {
					const row = new Text(kind, 0, 0);
					chatContainer.addChild(row);
					return row;
				},
				renderDeferredUserInput: () => undefined,
			};
			const render = Reflect.get(InteractiveMode.prototype, "renderSessionEntries") as (
				this: typeof mode,
				entries: SessionEntry[],
			) => void;
			assert.equal(manager.getEntry("broken")?.parentId, "broken");
			assert.ok(manager.getEntry("previous"));
			assert.equal(manager.hasFullHistory(), false);
			render.call(mode, manager.buildContextEntries());

			const output = stripAnsi(chatContainer.render(120).join("\n"));
			assert.match(output, /assistant/);
			assert.doesNotMatch(output, /Anthropic dropped/);
		} finally {
			await manager?.getSessionStore().close();
			await rm(directory, { recursive: true, force: true });
		}
	});

	// Upstream #9391: an unchanged cumulative drop count is not a new warning.
	test("suppresses unchanged drops but reports an increased count", () => {
		initTheme("dark");
		const mode = {
			chatContainer: new Container(),
			settingsManager: { getShowCacheMissNotices: () => true },
			sessionManager: {
				getBranch: (): SessionEntry[] => [
					{ type: "message", id: "previous", parentId: null, timestamp: new Date(1).toISOString(), message },
				],
			},
		};
		const show = Reflect.get(InteractiveMode.prototype, "maybeShowAssistantDiagnostics") as (
			this: typeof mode,
			message: AssistantMessage,
		) => void;
		show.call(mode, message);
		expect(mode.chatContainer.children).toHaveLength(0);
		show.call(mode, {
			...message,
			diagnostics: [{ type: "anthropic_input_transformations", timestamp: 2, details: { droppedBlockCount: 2 } }],
		});
		expect(stripAnsi(mode.chatContainer.render(120).join("\n"))).toContain(
			"Anthropic dropped 2 thinking blocks (details in session)",
		);
	});

	test("shows a service tier warning whether or not cache miss notices are enabled (#3529)", () => {
		initTheme("dark");
		const warning = "ultrafast isn't available for gpt-5.6-sol on this account; ran at default";
		const warned: AssistantMessage = {
			...message,
			diagnostics: [
				{ type: "service_tier_unavailable", timestamp: 1, details: { severity: "warning", message: warning } },
			],
		};
		const show = Reflect.get(InteractiveMode.prototype, "maybeShowAssistantDiagnostics") as (
			this: {
				chatContainer: Container;
				settingsManager: { getShowCacheMissNotices(): boolean };
				sessionManager: { getBranch(): SessionEntry[] };
			},
			message: AssistantMessage,
		) => void;
		for (const enabled of [true, false]) {
			const mode = {
				chatContainer: new Container(),
				settingsManager: { getShowCacheMissNotices: () => enabled },
				sessionManager: { getBranch: (): SessionEntry[] => [] },
			};
			show.call(mode, warned);
			const output = stripAnsi(mode.chatContainer.render(120).join("\n"));
			assert.ok(output.includes(`Warning: ${warning}`));
		}
	});
});
