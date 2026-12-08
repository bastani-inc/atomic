import assert from "node:assert/strict";
import { type AssistantMessage, fauxAssistantMessage, fauxToolCall } from "@bastani/atomic-ai/compat";
import { Container, resetCapabilitiesCache, setCapabilities, stripTerminalSequences } from "@bastani/atomic-tui";
import { afterEach, beforeAll, beforeEach, test, vi } from "vitest";
import type { SessionEntry } from "../src/core/session-manager.js";
import { IMAGE_HOLD_MAX_MS, IMAGE_MIN_VISIBLE_MS } from "../src/modes/interactive/components/tool-image-hold.js";
import { WorkingRunMeter } from "../src/modes/interactive/components/working-run-meter.js";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";
import { getMarkdownTheme, initTheme } from "../src/modes/interactive/theme/theme.js";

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

function makeMode() {
	const chatContainer = new Container();
	const entries = (): SessionEntry[] => [];
	const proto = (name: string) => Reflect.get(InteractiveMode.prototype, name);
	return {
		isInitialized: true,
		programStatus: { handleEvent: vi.fn() },
		resetTranscriptSelection: vi.fn(),
		footer: { invalidate: vi.fn() },
		statusContainer: new Container(),
		chatContainer,
		resourceDisclosureContainer: new Container(),
		startupNoticesContainer: new Container(),
		pendingTools: new Map(),
		workingRunMeter: new WorkingRunMeter(),
		compactionQueuedMessages: [],
		deferredRenderedUserInputs: [],
		deferredRenderedUserInputComponents: new Map(),
		toolOutputExpanded: false,
		hideThinkingBlock: false,
		hiddenThinkingLabel: "thinking",
		outputPad: 1,
		sessionManager: {
			getCwd: () => "/workspace",
			getEntries: entries,
			getLeafId: () => null,
			getBranch: () => entries(),
		},
		session: {
			extensionRunner: {
				getMarkdownTransformers: () => [],
				getMessageRenderer: () => undefined,
				getEntryRenderer: () => undefined,
			},
			modelRuntime: { getModel: () => undefined },
		},
		settingsManager: {
			isProjectTrusted: () => true,
			getShowTerminalProgress: () => false,
			getShowCacheMissNotices: () => false,
			getShowImages: () => true,
			getImageWidthCells: () => 20,
			getMermaidRenderingMode: () => "streaming",
			getLatexRenderingEnabled: () => true,
		},
		mermaidMarkdownTransformer: (markdown: string) => markdown,
		mermaidMarkdownTransformerMode: "streaming",
		getMarkdownTransformers: proto("getMarkdownTransformers"),
		getMarkdownThemeWithSettings: () => getMarkdownTheme(),
		getRegisteredToolDefinition: () => undefined,
		maybeShowAssistantDiagnostics: vi.fn(),
		maybeShowInstallChangeWarning: vi.fn(),
		updatePendingMessagesDisplay: vi.fn(),
		showSessionUserMessage: vi.fn(),
		ui: { requestRender: vi.fn(), terminal: { setProgress: vi.fn() } },
		attachStartupNoticesContainer: proto("attachStartupNoticesContainer"),
		renderSessionEntries: proto("renderSessionEntries"),
		addRenderedChatEntry: proto("addRenderedChatEntry"),
		addMessageToChat: proto("addMessageToChat"),
		chatMessageRenderOptions: proto("chatMessageRenderOptions"),
		rebuildChatFromMessages: proto("rebuildChatFromMessages"),
		showStatus: proto("showStatus"),
	};
}

type Mode = ReturnType<typeof makeMode>;

async function emit(mode: Mode, event: object): Promise<void> {
	const handleEvent = Reflect.get(InteractiveMode.prototype, "handleEvent") as (
		this: Mode,
		event: object,
	) => Promise<void>;
	await handleEvent.call(mode, event);
}

/** Streams an assistant message of read calls, as the agent does before it runs them in parallel. */
async function startReads(mode: Mode, ids: readonly string[]): Promise<void> {
	const message: AssistantMessage = fauxAssistantMessage(
		ids.map((id) => fauxToolCall("read", { path: `${id}.png` }, { id })),
		{ stopReason: "toolUse" },
	);
	await emit(mode, { type: "message_start", message: { ...message, content: [] } });
	for (const [contentIndex, content] of message.content.entries())
		if (content.type === "toolCall")
			await emit(mode, {
				type: "message_update",
				message,
				assistantMessageEvent: { type: "toolcall_end", contentIndex, toolCall: content },
			});
	await emit(mode, { type: "message_end", message });
	for (const id of ids) await emit(mode, { type: "tool_execution_start", toolCallId: id, toolName: "read", args: {} });
}

async function finishRead(mode: Mode, id: string, options: { image?: boolean; isError?: boolean } = {}): Promise<void> {
	await emit(mode, {
		type: "tool_execution_end",
		toolCallId: id,
		toolName: "read",
		result: {
			content:
				options.image === false || options.isError
					? [{ type: "text", text: options.isError ? "ENOENT" : "text file" }]
					: [
							{ type: "text", text: "Read image file [image/png]" },
							{ type: "image", data: PNG, mimeType: "image/png" },
						],
		},
		isError: options.isError === true,
	});
}

function frame(mode: Mode): string[] {
	return mode.chatContainer.render(100);
}

function showsImage(lines: readonly string[]): boolean {
	return lines.some((line) => line.includes(KITTY_IMAGE));
}

function text(lines: readonly string[]): string {
	return lines.map((line) => stripTerminalSequences(line).trimEnd()).join("\n");
}

function expandAll(mode: Mode, expanded: boolean): void {
	for (const row of mode.chatContainer.children)
		if ("setExpanded" in row && typeof row.setExpanded === "function") row.setExpanded(expanded);
}

for (const count of [2, 5, 20]) {
	test(`a burst of ${count} batched image reads never draws an image and names the images in its one row (#8017)`, async () => {
		const mode = makeMode();
		const ids = Array.from({ length: count }, (_, index) => `r${index}`);
		await startReads(mode, ids);
		const frames: string[][] = [frame(mode)];
		for (const id of ids) {
			vi.advanceTimersByTime(7);
			await finishRead(mode, id);
			frames.push(frame(mode));
		}
		vi.advanceTimersByTime(IMAGE_HOLD_MAX_MS + IMAGE_MIN_VISIBLE_MS);
		frames.push(frame(mode));
		const flashed = frames.findIndex(showsImage);
		assert.equal(flashed, -1, `frame ${flashed} drew an image:\n${text(frames[flashed] ?? [])}`);
		assert.match(text(frames.at(-1) ?? []), new RegExp(`Read ${count} images`));
	});
}

test("a burst whose last call finishes first never draws that call's image (#8017)", async () => {
	const mode = makeMode();
	await startReads(mode, ["a", "b", "c"]);
	await finishRead(mode, "c");
	assert.equal(showsImage(frame(mode)), false, text(frame(mode)));
	assert.match(text(frame(mode)), /Reading 2 files and 1 image…/);
	await finishRead(mode, "a");
	assert.equal(showsImage(frame(mode)), false, text(frame(mode)));
	await finishRead(mode, "b");
	const last = frame(mode);
	assert.equal(showsImage(last), false, text(last));
	assert.match(text(last), /Read 3 images/);
});

test("a single image read is a one-call row that names its image, and expanding it shows the image at once (#8017)", async () => {
	const mode = makeMode();
	await startReads(mode, ["only"]);
	assert.match(text(frame(mode)), /Reading 1 file…/);
	await finishRead(mode, "only");
	assert.equal(showsImage(frame(mode)), false, text(frame(mode)));
	assert.match(text(frame(mode)), /Read 1 image/);
	expandAll(mode, true);
	assert.equal(showsImage(frame(mode)), true, text(frame(mode)));
	expandAll(mode, false);
	assert.equal(showsImage(frame(mode)), false, text(frame(mode)));
});

test("an image read next to a failed read stays in its own row and the failure is drawn on its own (#8017)", async () => {
	const mode = makeMode();
	await startReads(mode, ["image", "missing"]);
	await finishRead(mode, "image");
	assert.equal(showsImage(frame(mode)), false, text(frame(mode)));
	vi.advanceTimersByTime(40);
	await finishRead(mode, "missing", { isError: true });
	const lines = text(frame(mode));
	assert.equal(showsImage(frame(mode)), false, lines);
	assert.match(lines, /Read 1 image/);
	assert.match(lines, /Read\(missing\.png\)/);
});

test("a slow batch draws no image while it runs or after, however long it takes (#8017)", async () => {
	const mode = makeMode();
	await startReads(mode, ["image", "slow"]);
	await finishRead(mode, "image");
	vi.advanceTimersByTime(IMAGE_HOLD_MAX_MS + IMAGE_MIN_VISIBLE_MS);
	assert.equal(showsImage(frame(mode)), false, text(frame(mode)));
	assert.match(text(frame(mode)), /Reading 1 file and 1 image…/);
	await finishRead(mode, "slow", { image: false });
	vi.advanceTimersByTime(IMAGE_MIN_VISIBLE_MS);
	const folded = frame(mode);
	assert.equal(showsImage(folded), false, text(folded));
	assert.match(text(folded), /Read 1 file and 1 image/);
});

test("expanding tool output shows the images of a running batch at once, and collapsing folds at once", async () => {
	const mode = makeMode();
	await startReads(mode, ["image", "slow"]);
	await finishRead(mode, "image");
	assert.equal(showsImage(frame(mode)), false);
	expandAll(mode, true);
	assert.equal(showsImage(frame(mode)), true, "expanded rows are never held");
	await finishRead(mode, "slow", { image: false });
	expandAll(mode, false);
	const collapsed = frame(mode);
	assert.equal(showsImage(collapsed), false, text(collapsed));
	assert.match(text(collapsed), /Read 1 file and 1 image/);
});

test("an image read joined by a later turn's read keeps one row that never draws the image (#8017)", async () => {
	const mode = makeMode();
	await startReads(mode, ["first"]);
	await finishRead(mode, "first");
	assert.equal(showsImage(frame(mode)), false);
	assert.match(text(frame(mode)), /Read 1 image/);
	vi.advanceTimersByTime(50);
	await startReads(mode, ["second"]);
	assert.match(text(frame(mode)), /Reading 1 file and 1 image…/);
	await finishRead(mode, "second", { image: false });
	vi.advanceTimersByTime(IMAGE_MIN_VISIBLE_MS);
	const folded = frame(mode);
	assert.equal(showsImage(folded), false, text(folded));
	assert.match(text(folded), /Read 1 file and 1 image/);
});
