/**
 * A subagent's chat opened on the isolated engine's host shows a tool result's image as the host's main chat does: the
 * engine draws the subagent's transcript with the host chat's image settings, which every frame request carries.
 */
import assert from "node:assert/strict";
import {
	type Component,
	getKeybindings,
	resetCapabilitiesCache,
	setCapabilities,
	setKeybindings,
	stripTerminalSequences,
} from "@bastani/atomic-tui";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { taskFixture } from "../../../test/helpers/task-projection.ts";
import type { AgentSession, AgentSessionEvent } from "../src/core/agent-session.js";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { bindOwnerTaskStore } from "../src/core/tasks/owner-store.js";
import type { TaskTranscriptSource } from "../src/core/tasks/supervisor.js";
import { AgentViewSwitcher } from "../src/modes/interactive/agent-view/agent-view-switcher.ts";
import { openRemoteAgentViewPort } from "../src/modes/interactive/agent-view/remote-port.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { EngineCustomUiService } from "../src/modes/interactive-engine/engine-custom-ui.ts";
import {
	type EngineHostRenderSettings,
	type InteractiveEngineCommand,
	type InteractiveEngineMessage,
	parseInteractiveEngineMessage,
	serializeInteractiveEngineFrame,
} from "../src/modes/interactive-engine/protocol.ts";
import { RemoteComponentController } from "../src/modes/interactive-engine/remote-component.ts";
import { bindEngineAgentView, handleAgentViewCommand } from "../src/modes/rpc/agent-view-rpc.ts";
import type { AgentViewRpcCommandBody } from "../src/modes/rpc/agent-view-rpc-types.ts";
import { createRpcExtensionUIContext } from "../src/modes/rpc/rpc-extension-ui.ts";
import { assistant, flush, mainScreen } from "./helpers/agent-view-screen.ts";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const FRAME_WAIT = { timeout: 10_000, interval: 20 };
const drawsKittyImage = (line: string) => line.includes("\x1b_G");

let previousKeys: ReturnType<typeof getKeybindings>;
beforeEach(() => {
	initTheme("dark");
	previousKeys = getKeybindings();
	setKeybindings(new KeybindingsManager());
	setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
});
afterEach(() => {
	setKeybindings(previousKeys);
	resetCapabilitiesCache();
});

/** A background subagent whose session read a PNG: a `read` call and its image result. */
async function subagentThatReadAnImage() {
	const fixture = taskFixture();
	await fixture.start("Look at the screenshot");
	const session = SessionManager.inMemory();
	await session.appendMessage({ role: "user", content: "Look at the screenshot", timestamp: 0 });
	await session.appendMessage(
		assistant("", {
			content: [{ type: "toolCall", id: "read-shot", name: "read", arguments: { path: "shot.png" } }],
			stopReason: "toolUse",
		}),
	);
	await session.appendMessage({
		role: "toolResult",
		toolCallId: "read-shot",
		toolName: "read",
		content: [{ type: "image", data: PNG, mimeType: "image/png" }],
		isError: false,
		timestamp: 1,
	});
	await session.appendMessage(assistant("the screenshot shows a dot"));
	const transcript: TaskTranscriptSource = Object.assign(session, {
		subscribe: (_listener: (event: AgentSessionEvent) => void) => () => {},
		isRunning: () => true,
	});
	fixture.runners[0]!.context.bindTranscript(transcript);
	return { fixture, taskId: fixture.store.tasks[0]!.ref.taskId };
}

/**
 * The engine's agent views over `sub`'s task store, with the engine's own extension UI as `rpc` mode creates it, wired
 * to the host screen `ui` whose chat has `hostSettings`.
 */
function enginePair(
	ui: ReturnType<typeof mainScreen>,
	sub: Awaited<ReturnType<typeof subagentThatReadAnImage>>,
	hostSettings: EngineHostRenderSettings,
) {
	const hostListeners = new Set<(message: InteractiveEngineMessage) => void>();
	const child = new EngineCustomUiService((line) => {
		const message = parseInteractiveEngineMessage(line);
		if (!message) return;
		for (const listener of [...hostListeners]) listener(message);
	}, new KeybindingsManager());
	const session = {} as AgentSession;
	bindOwnerTaskStore(session, sub.fixture.store);
	const unbind = bindEngineAgentView({
		session,
		send: (message) => {
			for (const listener of [...hostListeners]) listener(message);
		},
		customUi: child,
		ui: createRpcExtensionUIContext({ output: () => {}, pendingExtensionRequests: new Map(), customUi: child }),
	});
	const runtime = {
		onEngineMessage: (listener: (message: InteractiveEngineMessage) => void) => {
			hostListeners.add(listener);
			return () => hostListeners.delete(listener);
		},
		onGenerationEnded: () => () => {},
		sendEngineCommand: (command: InteractiveEngineCommand) =>
			child.handleLine(serializeInteractiveEngineFrame(command)),
		getGeneration: () => 1,
		async requestAgentView<T>(command: AgentViewRpcCommandBody): Promise<T> {
			const response = await handleAgentViewCommand(command, session);
			if (!response.success) throw new Error(response.error);
			return (response as { data?: unknown }).data as T;
		},
	};
	new RemoteComponentController(
		runtime as never,
		{
			requestRender: () => ui.tui.requestRender(),
			setWidget: (_key: string, _factory: ((tui: unknown) => Component) | undefined) => {},
			custom: () => new Promise(() => {}),
			onWidgetRelease: () => () => {},
		} as never,
		{ isFullscreen: () => true, onRendererReplaced: () => () => {}, chatRenderSettings: () => hostSettings },
	);
	const switcher = new AgentViewSwitcher(
		(taskId) => openRemoteAgentViewPort(runtime as never, taskId, { width: ui.terminal.columns, rows: 16 }),
		() => {},
	);
	return {
		switcher,
		dispose: () => {
			unbind();
			child.dispose();
		},
	};
}

/** The host chat's settings, with tool output expanded unless `expanded` is false: a collapsed row draws no image. */
function hostSettings(
	images: { showImages: boolean; imageWidthCells: number },
	expanded = true,
): EngineHostRenderSettings {
	return {
		hideThinkingBlock: false,
		toolOutputExpanded: expanded,
		fullscreenScrollbar: "auto",
		fullscreenWheelScrollLines: "auto",
		...images,
	};
}

async function shownSubagentScreen(settings: EngineHostRenderSettings): Promise<string[]> {
	const ui = mainScreen();
	const sub = await subagentThatReadAnImage();
	const engine = enginePair(ui, sub, settings);
	const uninstall = ui.bind(engine.switcher);
	try {
		assert.equal(await engine.switcher.view(sub.taskId), true);
		await vi.waitFor(() => {
			assert.ok(
				ui.screen().some((line) => /the screenshot shows a dot/.test(line)),
				ui.screen().join("\n"),
			);
		}, FRAME_WAIT);
		await flush();
		ui.tui.renderNow();
		return ui.tui.getScreenLines();
	} finally {
		uninstall();
		engine.dispose();
		ui.tui.stop();
		await sub.fixture.dispose();
	}
}

describe("a subagent's chat on the isolated engine's host", () => {
	test("shows a tool result's image when the host chat shows images", async () => {
		const screen = await shownSubagentScreen(hostSettings({ showImages: true, imageWidthCells: 20 }));
		assert.ok(screen.some(drawsKittyImage), screen.join("\n"));
	});

	test("follows the host chat turning images on while the subagent is shown", async () => {
		const settings = hostSettings({ showImages: false, imageWidthCells: 20 });
		const ui = mainScreen();
		const sub = await subagentThatReadAnImage();
		const engine = enginePair(ui, sub, settings);
		const uninstall = ui.bind(engine.switcher);
		try {
			assert.equal(await engine.switcher.view(sub.taskId), true);
			await vi.waitFor(
				() => assert.ok(ui.screen().some((line) => /the screenshot shows a dot/.test(line))),
				FRAME_WAIT,
			);
			assert.ok(!ui.tui.getScreenLines().some(drawsKittyImage));
			settings.showImages = true;
			await vi.waitFor(() => {
				ui.tui.renderNow();
				assert.ok(ui.tui.getScreenLines().some(drawsKittyImage), ui.tui.getScreenLines().join("\n"));
			}, FRAME_WAIT);
		} finally {
			uninstall();
			engine.dispose();
			ui.tui.stop();
			await sub.fixture.dispose();
		}
	});

	test("names a tool result's image in its collapsed row and draws none (#8017)", async () => {
		const screen = await shownSubagentScreen(hostSettings({ showImages: true, imageWidthCells: 20 }, false));
		assert.ok(!screen.some(drawsKittyImage), screen.join("\n"));
		assert.ok(
			screen.some((line) => /Read 1 image/.test(stripTerminalSequences(line))),
			screen.join("\n"),
		);
	});

	test("leaves a tool result's image out when the host chat hides images", async () => {
		const screen = await shownSubagentScreen(hostSettings({ showImages: false, imageWidthCells: 20 }));
		assert.ok(!screen.some(drawsKittyImage), screen.join("\n"));
	});
});
