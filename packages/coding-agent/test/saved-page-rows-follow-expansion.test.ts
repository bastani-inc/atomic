import assert from "node:assert/strict";
import type { AgentMessage } from "@bastani/atomic-agent-core";
import { fauxAssistantMessage, fauxText, fauxToolCall, type ToolResultMessage } from "@bastani/atomic-ai/compat";
import { resetCapabilitiesCache, setCapabilities, stripTerminalSequences } from "@bastani/atomic-tui";
import { afterEach, beforeAll, test } from "vitest";
import { bindSavedTaskOrigins } from "../src/core/tasks/transcript-origin.ts";
import { createLoadedToolDefinition } from "../src/core/tools/index.ts";
import { ChatSessionHost } from "../src/modes/interactive/components/chat-session-host.ts";
import type { ChatSessionHostOpts } from "../src/modes/interactive/components/chat-session-host-types.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

beforeAll(() => initTheme("dark", false));
afterEach(() => resetCapabilitiesCache());

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function read(id: string): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: "read",
		content: [{ type: "text", text: `contents of ${id}` }],
		isError: false,
		timestamp: 1,
	};
}

/** A finished subagent's saved page: four reads in one message, which fold into "Read 4 files". */
function savedPage(): AgentMessage[] {
	const ids = ["a", "b", "c", "d"];
	const messages: AgentMessage[] = [
		{ role: "user", content: "Read the four files", timestamp: 1 },
		fauxAssistantMessage(
			ids.map((id) => fauxToolCall("read", { path: `${id}.ts` }, { id })),
			{ stopReason: "toolUse" },
		),
		...ids.map(read),
		fauxAssistantMessage(fauxText("Done reading.")),
	];
	bindSavedTaskOrigins(messages, new Map(messages.map((message, index) => [message, `page:${index + 1}`])));
	return messages;
}

function hostOptions(expanded: () => boolean, showImages: () => boolean = () => true): ChatSessionHostOpts {
	return {
		style: {
			dim: String,
			text: String,
			textMuted: String,
			accent: String,
			accentBold: String,
			rule: (_hex, text) => text,
			cursor: () => "",
			blank: (width) => " ".repeat(width),
			editorRuleColor: () => "#ffffff",
		},
		editorTheme: {
			borderColor: String,
			selectList: {
				selectedPrefix: String,
				selectedText: String,
				description: String,
				scrollInfo: String,
				noMatch: String,
			},
		},
		requestRender: () => {},
		getCwd: () => "/workspace",
		savedTaskPages: true,
		getChatRenderSettings: () => ({
			toolOutputExpanded: expanded(),
			showImages: showImages(),
			imageWidthCells: 20,
			getToolDefinition: (name: string) => createLoadedToolDefinition(name as "read", "/workspace"),
		}),
	};
}

function rows(host: ChatSessionHost): string[] {
	return host.renderBody(100, 200).map((line) => stripTerminalSequences(line).trimEnd());
}

test("Ctrl+O expands and collapses the folded calls of a finished subagent's saved page", () => {
	let expanded = false;
	const host = new ChatSessionHost(hostOptions(() => expanded));
	try {
		host.replaceMessages(savedPage());
		assert.equal(rows(host).filter((row) => /Read 4 files/.test(row)).length, 1, rows(host).join("\n"));
		expanded = true;
		host.toolOutputToggled();
		let shown = rows(host);
		assert.equal(shown.filter((row) => /Read 4 files/.test(row)).length, 0, shown.join("\n"));
		assert.equal(shown.filter((row) => /Read\(/.test(row)).length, 4, shown.join("\n"));
		expanded = false;
		host.toolOutputToggled();
		shown = rows(host);
		assert.equal(shown.filter((row) => /Read 4 files/.test(row)).length, 1, shown.join("\n"));
		assert.equal(shown.filter((row) => /Read\(/.test(row)).length, 0, shown.join("\n"));
	} finally {
		host.dispose();
	}
});

test("a finished subagent's saved image read follows the chat turning images off and on", () => {
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
	let showImages = true;
	const host = new ChatSessionHost(
		hostOptions(
			() => false,
			() => showImages,
		),
	);
	try {
		const messages: AgentMessage[] = [
			{ role: "user", content: "Look at the screenshot", timestamp: 1 },
			fauxAssistantMessage([fauxToolCall("read", { path: "shot.png" }, { id: "shot" })], { stopReason: "toolUse" }),
			{
				role: "toolResult",
				toolCallId: "shot",
				toolName: "read",
				content: [
					{ type: "text", text: "Read image file [image/png]" },
					{ type: "image", data: PNG, mimeType: "image/png" },
				],
				isError: false,
				timestamp: 1,
			},
			fauxAssistantMessage(fauxText("It shows a dot.")),
		];
		bindSavedTaskOrigins(messages, new Map(messages.map((message, index) => [message, `page:${index + 1}`])));
		host.replaceMessages(messages);
		const drawsImage = () => host.renderBody(100, 200).some((line) => line.includes("\x1b_G"));
		assert.equal(drawsImage(), true);
		showImages = false;
		assert.equal(drawsImage(), false, "the kept row stops drawing its image");
		showImages = true;
		assert.equal(drawsImage(), true, "and draws it again");
	} finally {
		host.dispose();
	}
});
