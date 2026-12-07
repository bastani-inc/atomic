import assert from "node:assert/strict";
import { resetCapabilitiesCache, setCapabilities, stripTerminalSequences } from "@bastani/atomic-tui";
import { afterEach, beforeAll, beforeEach, test } from "vitest";
import type { AgentSession } from "../src/core/agent-session.js";
import { setCallbackActivityReporter } from "../src/core/callback-activity.js";
import { IMAGE_MIN_VISIBLE_MS, imageHoldOf } from "../src/modes/interactive/components/tool-image-hold.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { EngineRenderService } from "../src/modes/interactive-engine/engine-render-service.js";
import type { IsolatedInteractiveRuntime } from "../src/modes/interactive-engine/isolated-runtime.js";
import {
	type InteractiveEngineCommand,
	type InteractiveEngineMessage,
	parseInteractiveEngineMessage,
	serializeInteractiveEngineFrame,
} from "../src/modes/interactive-engine/protocol.js";
import { RemoteToolExecutionComponent } from "../src/modes/interactive-engine/remote-renderer.js";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const KITTY_IMAGE = "\x1b_G";

beforeAll(() => initTheme("dark", false));
beforeEach(() => setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true }));

const closers: Array<() => void> = [];
afterEach(() => {
	for (const close of closers.splice(0)) close();
	resetCapabilitiesCache();
});

function isolatedEngine() {
	const listeners = new Set<(message: InteractiveEngineMessage) => void>();
	const sent: InteractiveEngineCommand[] = [];
	setCallbackActivityReporter({ started() {}, finished() {} });
	const service = new EngineRenderService((line) => {
		const message = parseInteractiveEngineMessage(line.trim());
		if (message) for (const listener of [...listeners]) listener(message);
	});
	service.bindSession({
		extensionRunner: { resolveToolRenderers: () => undefined },
		getToolDefinition: () => undefined,
		sessionManager: { getCwd: () => "/workspace" },
	} as unknown as AgentSession);
	const runtime = {
		onEngineMessage(listener: (message: InteractiveEngineMessage) => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		sendEngineCommand(command: InteractiveEngineCommand) {
			sent.push(command);
			service.handleLine(serializeInteractiveEngineFrame(command).trim());
		},
	} as unknown as IsolatedInteractiveRuntime;
	closers.push(() => {
		service.dispose();
		setCallbackActivityReporter(undefined);
	});
	return { runtime, sent };
}

async function settledFrame(
	row: RemoteToolExecutionComponent,
	accept: (lines: string[]) => boolean,
): Promise<string[]> {
	const deadline = Date.now() + 10_000;
	for (;;) {
		const lines = row.render(100);
		if (lines.length > 0 && accept(lines)) return lines;
		if (Date.now() > deadline) throw new Error(`no matching frame:\n${lines.map(stripTerminalSequences).join("\n")}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

function showsImage(lines: readonly string[]): boolean {
	return lines.some((line) => line.includes(KITTY_IMAGE));
}

function imageRead(runtime: IsolatedInteractiveRuntime, id: string): RemoteToolExecutionComponent {
	const row = new RemoteToolExecutionComponent("read", id, { path: `${id}.png` }, { outputPad: 1 }, runtime, () => {});
	row.setArgsComplete();
	row.markExecutionStarted();
	row.updateResult({
		content: [
			{ type: "text", text: "Read image file [image/png]" },
			{ type: "image", data: PNG, mimeType: "image/png" },
		],
		isError: false,
	});
	return row;
}

test("the isolated engine draws a provisional read's text without its image until its batch settles", async () => {
	const { runtime, sent } = isolatedEngine();
	const row = imageRead(runtime, "held");
	imageHoldOf(row)?.setProvisional(true);
	const held = await settledFrame(row, (lines) => lines.some((line) => /image/.test(stripTerminalSequences(line))));
	assert.equal(showsImage(held), false, held.map(stripTerminalSequences).join("\n"));
	const command = sent.findLast((entry) => entry.type === "engine_tool_render");
	assert.equal(command?.type === "engine_tool_render" && command.imagesHeld, true);
	imageHoldOf(row)?.setProvisional(false);
	await settledFrame(row, showsImage);
	row.dispose();
});

test("an isolated row that drew its image keeps it on screen for its minimum time before its group folds it", async () => {
	const { runtime } = isolatedEngine();
	const row = imageRead(runtime, "shown");
	const requestedAt = Date.now();
	await settledFrame(row, showsImage);
	row.setGroupRole({ kind: "head", clauses: [{ family: "read", count: 2 }] });
	assert.equal(showsImage(row.render(100)), true, "a fold right after the image was drawn waits");
	const folded = await settledFrame(row, (lines) =>
		lines.some((line) => /Read 2 files/.test(stripTerminalSequences(line))),
	);
	assert.equal(showsImage(folded), false);
	assert.ok(Date.now() - requestedAt >= IMAGE_MIN_VISIBLE_MS, `folded ${Date.now() - requestedAt} ms after the image`);
	row.dispose();
});
