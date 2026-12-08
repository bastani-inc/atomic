import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { resetCapabilitiesCache, setCapabilities, stripTerminalSequences } from "@bastani/atomic-tui";
import { afterEach, beforeAll, beforeEach, test, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import { ChatSessionHost } from "../src/modes/interactive/components/chat-session-host.ts";
import type { ChatSessionHostOpts } from "../src/modes/interactive/components/chat-session-host-types.ts";
import { IMAGE_HOLD_MAX_MS, IMAGE_MIN_VISIBLE_MS } from "../src/modes/interactive/components/tool-image-hold.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const KITTY_IMAGE = "\x1b_G";

beforeAll(() => initTheme("dark", false));
beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(5_000_000);
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
});
afterEach(() => {
	vi.useRealTimers();
	resetCapabilitiesCache();
});

function hostOptions(expanded: () => boolean): ChatSessionHostOpts {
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
		getChatRenderSettings: () => ({ toolOutputExpanded: expanded(), showImages: true, imageWidthCells: 20 }),
	};
}

function event(value: object): AgentSessionEvent {
	return value as AgentSessionEvent;
}

function startReads(host: ChatSessionHost, ids: readonly string[]): void {
	const message = fauxAssistantMessage(
		ids.map((id) => fauxToolCall("read", { path: `${id}.png` }, { id })),
		{ stopReason: "toolUse" },
	);
	host.applyAgentEvent(event({ type: "message_start", message: { ...message, content: [] } }));
	host.applyAgentEvent(event({ type: "message_end", message }));
	for (const id of ids)
		host.applyAgentEvent(event({ type: "tool_execution_start", toolCallId: id, toolName: "read", args: {} }));
}

function finishRead(host: ChatSessionHost, id: string, image = true): void {
	host.applyAgentEvent(
		event({
			type: "tool_execution_end",
			toolCallId: id,
			toolName: "read",
			result: {
				content: image
					? [
							{ type: "text", text: "Read image file [image/png]" },
							{ type: "image", data: PNG, mimeType: "image/png" },
						]
					: [{ type: "text", text: "text file" }],
			},
			isError: false,
		}),
	);
}

function frame(host: ChatSessionHost): string[] {
	return host.renderBody(100, 400);
}

function showsImage(lines: readonly string[]): boolean {
	return lines.some((line) => line.includes(KITTY_IMAGE));
}

function text(lines: readonly string[]): string {
	return lines.map((line) => stripTerminalSequences(line).trimEnd()).join("\n");
}

for (const count of [2, 5]) {
	test(`a live subagent chat never draws an image from a burst of ${count} batched reads (#8017)`, () => {
		const host = new ChatSessionHost(hostOptions(() => false));
		try {
			host.applyAgentEvent(event({ type: "agent_start" }));
			const ids = Array.from({ length: count }, (_, index) => `r${index}`);
			startReads(host, ids);
			const frames = [frame(host)];
			for (const id of ids) {
				vi.advanceTimersByTime(7);
				finishRead(host, id);
				frames.push(frame(host));
			}
			vi.advanceTimersByTime(IMAGE_HOLD_MAX_MS + IMAGE_MIN_VISIBLE_MS);
			frames.push(frame(host));
			const flashed = frames.findIndex(showsImage);
			assert.equal(flashed, -1, `frame ${flashed} drew an image:\n${text(frames[flashed] ?? [])}`);
			assert.match(text(frames.at(-1) ?? []), new RegExp(`Read ${count} images`));
		} finally {
			host.dispose();
		}
	});
}

test("a live subagent chat names a single image read in its one-call row (#8017)", () => {
	const host = new ChatSessionHost(hostOptions(() => false));
	try {
		host.applyAgentEvent(event({ type: "agent_start" }));
		startReads(host, ["only"]);
		assert.match(text(frame(host)), /Reading 1 file…/);
		finishRead(host, "only");
		assert.equal(showsImage(frame(host)), false, text(frame(host)));
		assert.match(text(frame(host)), /Read 1 image/);
	} finally {
		host.dispose();
	}
});

test("a live subagent chat draws no image from a slow batch while it runs or after (#8017)", () => {
	const host = new ChatSessionHost(hostOptions(() => false));
	try {
		host.applyAgentEvent(event({ type: "agent_start" }));
		startReads(host, ["image", "slow"]);
		finishRead(host, "image");
		vi.advanceTimersByTime(IMAGE_HOLD_MAX_MS + IMAGE_MIN_VISIBLE_MS);
		assert.equal(showsImage(frame(host)), false, text(frame(host)));
		assert.match(text(frame(host)), /Reading 1 file and 1 image…/);
		finishRead(host, "slow", false);
		const folded = frame(host);
		assert.equal(showsImage(folded), false, text(folded));
		assert.match(text(folded), /Read 1 file and 1 image/);
	} finally {
		host.dispose();
	}
});

test("a live subagent chat with tool output expanded shows the images of a running batch at once", () => {
	let expanded = false;
	const host = new ChatSessionHost(hostOptions(() => expanded));
	try {
		host.applyAgentEvent(event({ type: "agent_start" }));
		startReads(host, ["image", "slow"]);
		finishRead(host, "image");
		assert.equal(showsImage(frame(host)), false);
		expanded = true;
		assert.equal(showsImage(frame(host)), true, text(frame(host)));
		finishRead(host, "slow", false);
		expanded = false;
		const collapsed = frame(host);
		assert.equal(showsImage(collapsed), false, text(collapsed));
		assert.match(text(collapsed), /Read 1 file and 1 image/);
	} finally {
		host.dispose();
	}
});
