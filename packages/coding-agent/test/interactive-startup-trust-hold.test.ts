import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	Container,
	getKeybindings,
	resetCapabilitiesCache,
	setCapabilities,
	setKeybindings,
	stripTerminalSequences,
	TuiMainScreen,
} from "@bastani/atomic-tui";
import { afterEach, beforeAll, beforeEach, test, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { handleStartupFailures } from "../src/cli/startup-failures.ts";
import { KeybindingsManager } from "../src/core/keybindings.js";
import { CustomEditor } from "../src/modes/interactive/components/custom-editor.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.js";
import { getEditorTheme, initTheme } from "../src/modes/interactive/theme/theme.js";

const startup = vi.hoisted(() => ({
	trustSettled: vi.fn(async () => {}),
	select: vi.fn(),
	input: vi.fn(),
}));

vi.mock("../src/modes/interactive-engine/extension-ui-bridge.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/modes/interactive-engine/extension-ui-bridge.ts")>()),
	waitForInteractiveEngineBound: vi.fn(async () => {}),
	waitForInteractiveEngineProjectTrust: startup.trustSettled,
}));

vi.mock("../src/cli/startup-ui.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/cli/startup-ui.ts")>()),
	showStartupSelector: startup.select,
	showStartupInput: startup.input,
}));

vi.mock("../src/modes/interactive/interactive-initial-session-binding.ts", () => ({
	bindInitialEagerSession: vi.fn(async () => {}),
}));

vi.mock("../src/modes/interactive/interactive-model-catalog-startup.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/modes/interactive/interactive-model-catalog-startup.ts")>()),
	updateProviderCountFromSnapshot: vi.fn(),
}));

const TRUST_WARNING = "This project is not trusted.";
const TRUST_PROMPT = "Trust project folder?";
const TRUST_OPTIONS = ["Trust", "Trust (this session only)", "Do not trust", "Do not trust (this session only)"];

let projectDir: string;

beforeAll(() => initTheme("dark"));
beforeEach(() => {
	setCapabilities({ images: null, trueColor: true, hyperlinks: true });
	startup.trustSettled.mockReset().mockResolvedValue(undefined);
	startup.select.mockReset();
	startup.input.mockReset();
	projectDir = mkdtempSync(join(tmpdir(), "atomic-startup-trust-hold-"));
	mkdirSync(join(projectDir, ".atomic"));
	writeFileSync(join(projectDir, ".atomic", "settings.json"), JSON.stringify({ defaultTools: ["+codemode"] }));
});
afterEach(() => {
	resetCapabilitiesCache();
	rmSync(projectDir, { recursive: true, force: true });
});

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((promiseResolve, promiseReject) => {
		resolve = promiseResolve;
		reject = promiseReject;
	});
	return { promise, resolve, reject };
}

function flush(): Promise<void> {
	return new Promise((resolve) => setImmediate(resolve));
}

interface HeldMode {
	mode: InteractiveMode;
	start: ReturnType<typeof vi.fn>;
	editorContainer: Container;
	chatContainer: Container;
	keybindings: KeybindingsManager;
	trust: { granted: boolean };
}

function createMode(options: {
	holdTuiForStartupTrust: boolean;
	startupTrustPromptPossible?: boolean;
	startupInputCapture?: { consume(): { text: string; submissions: string[]; heldForStartupDecision?: true } };
}): HeldMode {
	const start = vi.fn();
	const editorContainer = new Container();
	const chatContainer = new Container();
	const startupNoticesContainer = new Container();
	chatContainer.addChild(startupNoticesContainer);
	const trust = { granted: false };
	const keybindings = KeybindingsManager.create(projectDir);
	const editor = {
		text: "",
		render: () => [],
		handleInput: vi.fn(),
		setText(text: string) {
			this.text = text;
		},
		getText() {
			return this.text;
		},
	};
	const mode = {
		init: InteractiveMode.prototype.init,
		renderInitialMessages: InteractiveMode.prototype.renderInitialMessages,
		startSessionRecovery: vi.fn(),
		showExtensionSelector: InteractiveMode.prototype.showExtensionSelector,
		showExtensionConfirm: InteractiveMode.prototype.showExtensionConfirm,
		showExtensionInput: InteractiveMode.prototype.showExtensionInput,
		pushExtensionDialog: InteractiveMode.prototype.pushExtensionDialog,
		removeExtensionDialog: InteractiveMode.prototype.removeExtensionDialog,
		showTopExtensionDialog: InteractiveMode.prototype.showTopExtensionDialog,
		extensionDialogs: [],
		disposeActiveSelector: vi.fn(),
		programStatus: { report: vi.fn(), setBlocked: vi.fn() },
		runtimeHost: {},
		session: { _getToolStatusWithoutGit: () => ({ missing: [] }) },
		keybindings,
		isInitialized: false,
		isShuttingDown: false,
		deferredStartupPending: false,
		registerSignalHandlers: vi.fn(),
		ui: { addChild: vi.fn(), setFocus: vi.fn(), start, requestRender: vi.fn() },
		headerContainer: new Container(),
		documentContainer: new Container(),
		chatContainer,
		pendingMessagesContainer: new Container(),
		statusContainer: new Container(),
		widgetContainerAbove: new Container(),
		usageMeter: new Container(),
		editorContainer,
		footerContainer: new Container(),
		widgetContainerBelow: new Container(),
		editor,
		defaultEditor: editor,
		startupNoticesContainer,
		renderWidgets: vi.fn(),
		mountInteractiveTui: vi.fn(),
		setupKeyHandlers: vi.fn(),
		setupEditorSubmitHandler: vi.fn(),
		pendingUserInputs: [],
		startupReplayInputs: [],
		footerDataProvider: { onBranchChange: vi.fn() },
		themeController: { applyFromSettings: vi.fn(async () => {}) },
		settingsManager: {
			getFullscreenScrollbar: () => "auto",
			getQuietStartup: () => false,
			isProjectTrusted: () => trust.granted,
		},
		sessionManager: {
			getSessionId: () => "session-1",
			getEntries: () => [],
			getLeafId: () => null,
			getCwd: () => projectDir,
		},
		getStartupIdentityText: () => "Atomic v0.0.0",
		shouldShowStartupHeader: () => true,
		showFullscreenModelScopeNotice: () => {},
		ensureManagedToolsReady: vi.fn(async () => {}),
		attachStartupNoticesContainer: vi.fn(),
		renderSessionEntries: vi.fn(),
		options: {
			holdTuiForStartupTrust: options.holdTuiForStartupTrust,
			startupInputCapture: options.startupInputCapture,
			startupTrustPromptPossible: options.startupTrustPromptPossible,
		},
	} as unknown as InteractiveMode;
	return { mode, start, editorContainer, chatContainer, keybindings, trust };
}

function transcript(chatContainer: Container): string {
	return stripTerminalSequences(chatContainer.render(200).join("\n"));
}

test("holds the interactive TUI until the engine settles startup project trust", async () => {
	const decision = deferred();
	startup.trustSettled.mockReturnValue(decision.promise);
	const { mode, start } = createMode({ holdTuiForStartupTrust: true });

	const init = mode.init();
	await flush();
	assert.equal(start.mock.calls.length, 0);

	decision.resolve();
	await init;
	assert.equal(start.mock.calls.length, 1);
});

test("starts the interactive TUI without waiting when no startup trust prompt is possible", async () => {
	startup.trustSettled.mockReturnValue(new Promise<void>(() => {}));
	const { mode, start } = createMode({ holdTuiForStartupTrust: false });

	await mode.init();

	assert.equal(start.mock.calls.length, 1);
	assert.equal(startup.trustSettled.mock.calls.length, 0);
});

test("starts the interactive TUI when the engine fails while startup trust is pending", async () => {
	startup.trustSettled.mockRejectedValue(new Error("Agent process exited"));
	const { mode, start } = createMode({ holdTuiForStartupTrust: true });

	await mode.init();

	assert.equal(start.mock.calls.length, 1);
});

test("shows the startup trust prompt standalone instead of mounting it in the held TUI", async () => {
	const decision = deferred();
	const answer = deferred<string | undefined>();
	startup.trustSettled.mockReturnValue(decision.promise);
	startup.select.mockReturnValue(answer.promise);
	const { mode, start, editorContainer } = createMode({ holdTuiForStartupTrust: true });

	const init = mode.init();
	const selection = mode.showExtensionSelector(TRUST_PROMPT, TRUST_OPTIONS);
	await flush();

	assert.equal(startup.select.mock.calls.length, 1);
	assert.equal(startup.select.mock.calls[0]?.[1], TRUST_PROMPT);
	assert.deepEqual(
		startup.select.mock.calls[0]?.[2],
		TRUST_OPTIONS.map((option) => ({ label: option, value: option })),
	);
	assert.equal(editorContainer.children.length, 0);
	assert.equal(start.mock.calls.length, 0);

	answer.resolve("Trust (this session only)");
	assert.equal(await selection, "Trust (this session only)");
	decision.resolve();
	await init;
	assert.equal(start.mock.calls.length, 1);
});

test("routes a trust prompt buffered before init() to the standalone selector", async () => {
	const decision = deferred();
	const answer = deferred<string | undefined>();
	startup.trustSettled.mockReturnValue(decision.promise);
	startup.select.mockReturnValue(answer.promise);
	const { mode, start, editorContainer } = createMode({ holdTuiForStartupTrust: true });

	const selection = mode.showExtensionSelector(TRUST_PROMPT, TRUST_OPTIONS);
	const init = mode.init();
	await flush();

	assert.equal(startup.select.mock.calls.length, 1);
	assert.equal(editorContainer.children.length, 0);
	assert.equal(start.mock.calls.length, 0);

	answer.resolve("Trust (this session only)");
	assert.equal(await selection, "Trust (this session only)");
	decision.resolve();
	await init;
	assert.equal(start.mock.calls.length, 1);
});

test("shows startup trust confirmations and inputs standalone while the TUI is held", async () => {
	const decision = deferred();
	startup.trustSettled.mockReturnValue(decision.promise);
	startup.select.mockResolvedValue("Yes");
	startup.input.mockResolvedValue("approved");
	const { mode, editorContainer } = createMode({ holdTuiForStartupTrust: true });

	const init = mode.init();
	const confirmed = await mode.showExtensionConfirm("Hook trust", "Approve?");
	const typed = await mode.showExtensionInput("Hook reason", "why");

	assert.equal(confirmed, true);
	assert.equal(typed, "approved");
	assert.equal(startup.select.mock.calls[0]?.[1], "Hook trust\nApprove?");
	assert.equal(startup.input.mock.calls[0]?.[1], "Hook reason");
	assert.equal(editorContainer.children.length, 0);
	decision.resolve();
	await init;
});

test("mounts dialogs in the editor again once startup trust has settled", async () => {
	const { mode, editorContainer } = createMode({ holdTuiForStartupTrust: true });
	await mode.init();

	void mode.showExtensionSelector("Later question", ["A", "B"]);

	assert.equal(startup.select.mock.calls.length, 0);
	assert.equal(editorContainer.children.length, 1);
});

test("restores the interactive keybindings after a standalone startup dialog", async () => {
	const decision = deferred();
	startup.trustSettled.mockReturnValue(decision.promise);
	startup.select.mockImplementation(async () => {
		setKeybindings(KeybindingsManager.create(projectDir));
		return "Trust (this session only)";
	});
	const { mode, keybindings } = createMode({ holdTuiForStartupTrust: true });

	const init = mode.init();
	await mode.showExtensionSelector(TRUST_PROMPT, TRUST_OPTIONS);
	decision.resolve();
	await init;

	assert.equal(getKeybindings(), keybindings);
});

test("omits the untrusted warning once the startup trust prompt is accepted", async () => {
	const { mode, chatContainer, trust } = createMode({ holdTuiForStartupTrust: true });
	const notices = (mode as unknown as { startupNoticesContainer: Container }).startupNoticesContainer;
	startup.trustSettled.mockImplementation(async () => {
		trust.granted = true;
	});

	await mode.init();
	await vi.waitFor(() =>
		assert.equal(
			chatContainer.children.some(
				(child) => child !== notices && child instanceof Container && child.children.length === 0,
			),
			false,
		),
	);

	assert.equal(transcript(chatContainer).includes(TRUST_WARNING), false);
});

test("keeps the untrusted warning when the startup trust prompt is declined", async () => {
	const { mode, chatContainer } = createMode({ holdTuiForStartupTrust: true });

	await mode.init();

	await vi.waitFor(() => assert.equal(transcript(chatContainer).includes(TRUST_WARNING), true));
});

test("input typed before the startup trust prompt waits in the editor as a draft, with a notice", async () => {
	const { mode, chatContainer } = createMode({
		holdTuiForStartupTrust: true,
		startupInputCapture: {
			consume: () => ({ text: "", submissions: ["reply with PONG"], heldForStartupDecision: true }),
		},
	});

	await mode.init();

	const held = mode as unknown as { defaultEditor: { getText(): string }; pendingUserInputs: unknown[] };
	assert.equal(held.defaultEditor.getText(), "reply with PONG");
	assert.deepEqual(held.pendingUserInputs, []);
	assert.equal(
		transcript(chatContainer).includes("Your earlier input is in the prompt; press Enter to send it."),
		true,
	);
});

test("type-ahead waits as a draft when the project trust prompt may still come", async () => {
	const { mode, chatContainer } = createMode({
		holdTuiForStartupTrust: false,
		startupTrustPromptPossible: true,
		startupInputCapture: { consume: () => ({ text: " please", submissions: ["reply with PONG"] }) },
	});

	await mode.init();

	const held = mode as unknown as { defaultEditor: { getText(): string }; pendingUserInputs: unknown[] };
	assert.equal(held.defaultEditor.getText(), "reply with PONG\n please");
	assert.deepEqual(held.pendingUserInputs, []);
	assert.equal(
		transcript(chatContainer).includes("Your earlier input is in the prompt; press Enter to send it."),
		true,
	);
});

test("type-ahead is still sent when no project trust prompt can come", async () => {
	const { mode } = createMode({
		holdTuiForStartupTrust: false,
		startupInputCapture: { consume: () => ({ text: "", submissions: ["reply with PONG"] }) },
	});

	await mode.init();

	const held = mode as unknown as { pendingUserInputs: Array<{ text: string }> };
	assert.deepEqual(
		held.pendingUserInputs.map((input) => input.text),
		["reply with PONG"],
	);
});

test("a trust prompt in the interface keeps typed text as a draft and its Enter grants nothing", async () => {
	const { mode, editorContainer } = createMode({ holdTuiForStartupTrust: false });
	await mode.init();

	const answer = mode.showExtensionSelector(TRUST_PROMPT, TRUST_OPTIONS);
	const dialog = editorContainer.children.at(-1) as { handleInput(data: string): void };
	dialog.handleInput("reply with PONG");
	dialog.handleInput("\r");
	await flush();
	let answered = false;
	void answer.then(() => {
		answered = true;
	});
	await flush();
	assert.equal(answered, false, "Enter after typed text does not answer the trust prompt");

	dialog.handleInput("\x1b[A");
	dialog.handleInput("\r");
	assert.equal(await answer, "Do not trust");
	assert.equal((mode as unknown as { editor: { getText(): string } }).editor.getText(), "reply with PONG");
});

test("keeps earlier large pastes when trust-dialog text joins the editor draft (#5241)", async () => {
	const { mode, editorContainer, keybindings } = createMode({ holdTuiForStartupTrust: false });
	await mode.init();
	const editor = new CustomEditor(new TuiMainScreen(new VirtualTerminal(100, 30)), getEditorTheme(), keybindings);
	mode.editor = editor;
	const earlierText = "a line of the earlier prompt\n".repeat(12);
	editor.handleInput(`\x1b[200~${earlierText}\x1b[201~`);
	assert.notEqual(editor.getText(), earlierText);
	assert.equal(editor.getExpandedText(), earlierText);

	const answer = mode.showExtensionSelector(TRUST_PROMPT, TRUST_OPTIONS);
	const dialog = editorContainer.children.at(-1) as { handleInput(data: string): void };
	dialog.handleInput("more prompt text");
	dialog.handleInput("\x1b");
	assert.equal(await answer, undefined);

	assert.equal(editor.getExpandedText(), `${earlierText}\nmore prompt text`);
});

test("an unsent editor draft cannot answer a newly opened trust question (#5241)", async () => {
	const { mode, editorContainer } = createMode({ holdTuiForStartupTrust: false });
	await mode.init();
	mode.editor.setText("hello");
	const answer = mode.showExtensionSelector(TRUST_PROMPT, TRUST_OPTIONS);
	const dialog = editorContainer.children.at(-1) as { handleInput(data: string): void };
	let answered = false;
	void answer.then(() => {
		answered = true;
	});
	dialog.handleInput("\r");
	await flush();
	const answeredByDraft = answered;
	dialog.handleInput("\x1b[A");
	dialog.handleInput("\r");
	await answer;
	assert.equal(answeredByDraft, false);
	assert.equal(mode.editor.getText(), "hello");
});

test("a trust prompt in the interface opens on the choice that trusts and saves nothing", async () => {
	const { mode, editorContainer } = createMode({ holdTuiForStartupTrust: false });
	await mode.init();

	const answer = mode.showExtensionSelector(TRUST_PROMPT, TRUST_OPTIONS);
	(editorContainer.children.at(-1) as { handleInput(data: string): void }).handleInput("\r");

	assert.equal(await answer, "Do not trust (this session only)");
});

// Last in this file: the failure it reports stays claimed for this file's modules.
test("a failure reported while startup waits for project trust keeps the session from taking failures and the terminal (#8016)", async () => {
	const decision = deferred();
	startup.trustSettled.mockReturnValue(decision.promise);
	const { mode, start } = createMode({ holdTuiForStartupTrust: true });
	const printed: string[] = [];
	const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
	const error = vi.spyOn(console, "error").mockImplementation((text?: unknown) => {
		printed.push(String(text));
	});
	handleStartupFailures();
	const onException = process.listeners("uncaughtException").at(-1) as (failure: Error) => void;
	const onRejection = process.listeners("unhandledRejection").at(-1) as (...args: unknown[]) => void;
	try {
		const init = mode.init();
		await flush();
		onException(new Error("THE FAILURE"));
		decision.resolve();
		for (let turn = 0; turn < 200 && exit.mock.calls.length === 0; turn++) await flush();

		assert.deepEqual(exit.mock.calls, [[1]]);
		assert.ok(
			printed.some((text) => text.includes("THE FAILURE")),
			`the failure is reported:\n${printed.join("\n")}`,
		);
		assert.equal(mode.registerSignalHandlers.mock.calls.length, 0, "the session took failures over");
		assert.equal(start.mock.calls.length, 0, "the session's interface started");
		void init;
	} finally {
		process.off("uncaughtException", onException);
		process.off("unhandledRejection", onRejection);
		exit.mockRestore();
		error.mockRestore();
	}
});
