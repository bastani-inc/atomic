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

for (const count of [2, 5, 20]) {
	test(`a burst of ${count} batched image reads never flashes an image before folding into one row`, async () => {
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
		assert.match(text(frames.at(-1) ?? []), new RegExp(`Read ${count} files`));
	});
}

test("a burst whose last call finishes first never flashes that call's image", async () => {
	const mode = makeMode();
	await startReads(mode, ["a", "b", "c"]);
	await finishRead(mode, "c");
	assert.equal(showsImage(frame(mode)), false, text(frame(mode)));
	await finishRead(mode, "a");
	assert.equal(showsImage(frame(mode)), false, text(frame(mode)));
	await finishRead(mode, "b");
	const last = frame(mode);
	assert.equal(showsImage(last), false, text(last));
	assert.match(text(last), /Read 3 files/);
});

test("a single image read shows its image in the first frame after its result", async () => {
	const mode = makeMode();
	await startReads(mode, ["only"]);
	assert.equal(showsImage(frame(mode)), false);
	await finishRead(mode, "only");
	assert.equal(showsImage(frame(mode)), true, text(frame(mode)));
});

test("an image read whose batch ends without grouping shows its image once the batch settles", async () => {
	const mode = makeMode();
	await startReads(mode, ["image", "missing"]);
	await finishRead(mode, "image");
	assert.equal(showsImage(frame(mode)), false, text(frame(mode)));
	vi.advanceTimersByTime(40);
	await finishRead(mode, "missing", { isError: true });
	assert.equal(showsImage(frame(mode)), true, text(frame(mode)));
});

test("a slow batch shows a held image after the hold limit, then keeps it on screen before folding", async () => {
	const mode = makeMode();
	await startReads(mode, ["image", "slow"]);
	await finishRead(mode, "image");
	vi.advanceTimersByTime(IMAGE_HOLD_MAX_MS - 1);
	assert.equal(showsImage(frame(mode)), false, "held while the batch may still group it");
	vi.advanceTimersByTime(1);
	assert.equal(showsImage(frame(mode)), true, "shown once the hold limit passes");
	vi.advanceTimersByTime(100);
	await finishRead(mode, "slow", { image: false });
	assert.equal(showsImage(frame(mode)), true, "kept on screen although the batch folded");
	vi.advanceTimersByTime(IMAGE_MIN_VISIBLE_MS - 101);
	assert.equal(showsImage(frame(mode)), true, "still within its minimum time on screen");
	vi.advanceTimersByTime(1);
	const folded = frame(mode);
	assert.equal(showsImage(folded), false, text(folded));
	assert.match(text(folded), /Read 2 files/);
});

test("expanding tool output shows held images at once, and collapsing folds at once", async () => {
	const mode = makeMode();
	await startReads(mode, ["image", "slow"]);
	await finishRead(mode, "image");
	assert.equal(showsImage(frame(mode)), false);
	const rows = mode.chatContainer.children.filter(
		(child): child is typeof child & { setExpanded(expanded: boolean): void } => "setExpanded" in child,
	);
	for (const row of rows) row.setExpanded(true);
	assert.equal(showsImage(frame(mode)), true, "expanded rows are never held");
	await finishRead(mode, "slow", { image: false });
	for (const row of rows) row.setExpanded(false);
	const collapsed = frame(mode);
	assert.equal(showsImage(collapsed), false, text(collapsed));
	assert.match(text(collapsed), /Read 2 files/);
});

test("text, title and status of a held image read draw at once", async () => {
	const mode = makeMode();
	await startReads(mode, ["image", "slow"]);
	await finishRead(mode, "image");
	const lines = text(frame(mode));
	assert.match(lines, /Read\(image\.png\)|image\.png/);
	assert.equal(showsImage(frame(mode)), false);
});

test("an image read joined by a later turn's read keeps its image on screen for its minimum time", async () => {
	const mode = makeMode();
	await startReads(mode, ["first"]);
	await finishRead(mode, "first");
	assert.equal(showsImage(frame(mode)), true);
	vi.advanceTimersByTime(50);
	await startReads(mode, ["second"]);
	await finishRead(mode, "second", { image: false });
	assert.equal(showsImage(frame(mode)), true, "not folded while its minimum time runs");
	vi.advanceTimersByTime(IMAGE_MIN_VISIBLE_MS - 50);
	const folded = frame(mode);
	assert.equal(showsImage(folded), false, text(folded));
	assert.match(text(folded), /Read 2 files/);
});
