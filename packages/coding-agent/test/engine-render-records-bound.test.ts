import assert from "node:assert/strict";
import v8 from "node:v8";
import { afterEach, beforeAll, test } from "vitest";
import { collectGarbage } from "../../../test/helpers/collect-garbage.js";
import type { AgentSession } from "../src/core/agent-session.js";
import { setCallbackActivityReporter } from "../src/core/callback-activity.js";
import type { RendererChange } from "../src/core/extensions/runner.js";
import type { MessageRenderer } from "../src/core/extensions/types.js";
import { initTheme } from "../src/modes/interactive/theme/theme.js";
import { EngineRenderService } from "../src/modes/interactive-engine/engine-render-service.js";
import {
	type InteractiveEngineCommand,
	parseInteractiveEngineMessage,
	serializeInteractiveEngineFrame,
} from "../src/modes/interactive-engine/protocol.js";

// The engine draws each custom message the main chat shows, such as a task's completion notice, with a component and a
// screen of its own. With 100 subagents the chat gets thousands of notices an hour, and the host keeps every row
// (#7111): the engine must not keep a renderer for each of them.

beforeAll(() => {
	initTheme("dark");
});

const services: EngineRenderService[] = [];
afterEach(() => {
	for (const service of services.splice(0)) service.dispose();
	setCallbackActivityReporter(undefined);
});

/** `keepLines`: the rows whose frames the test reads; of the others it only notes that they were drawn. */
function engine(keepLines: ReadonlySet<string> = new Set()) {
	const frames = new Map<string, string[]>();
	const drawnIds = new Set<string>();
	/** Rows the engine told the host to draw again, with whether the host must drop the frame it keeps. */
	const invalidated = new Map<string, boolean>();
	setCallbackActivityReporter({ started() {}, finished() {} });
	const service = new EngineRenderService((line) => {
		const message = parseInteractiveEngineMessage(line.trim());
		if (message?.type === "engine_custom_invalidate")
			invalidated.set(message.componentId, message.evictCache === true);
		if (message?.type !== "engine_custom_frame") return;
		drawnIds.add(message.componentId);
		if (keepLines.has(message.componentId)) frames.set(message.componentId, message.lines);
	});
	services.push(service);
	let renderer: MessageRenderer | undefined;
	const listeners = new Set<(change: RendererChange) => void>();
	service.bindSession({
		extensionRunner: {
			getMessageRenderer: () => renderer,
			onRenderersChanged: (listener: (change: RendererChange) => void) => {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
		},
		getToolDefinition: () => undefined,
		sessionManager: { getCwd: () => "/" },
	} as unknown as AgentSession);
	/** An extension registers `next` as the notices' renderer. */
	const registerRenderer = (next: MessageRenderer) => {
		renderer = next;
		const change: RendererChange = {
			messageTypes: new Set(["task_completion"]),
			toolNames: new Set(),
			hasToolResolvers: false,
		};
		for (const listener of listeners) listener(change);
	};
	const render = (componentId: string, text: string) =>
		service.handleLine(
			serializeInteractiveEngineFrame({
				type: "engine_message_render",
				componentId,
				requestId: 1,
				width: 100,
				message: { role: "custom", customType: "task_completion", content: text, display: true, timestamp: 1 },
				expanded: false,
				outputPad: 1,
			} satisfies InteractiveEngineCommand).trim(),
		);
	const drawn = async (componentIds: readonly string[]) => {
		const deadline = Date.now() + 30_000;
		while (componentIds.some((id) => !drawnIds.has(id))) {
			if (Date.now() > deadline) throw new Error("the engine did not draw every row");
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
	};
	return { frames, drawnIds, invalidated, render, drawn, registerRenderer };
}

const notice = (index: number) =>
	`Background shell completed: npm test -- shard ${index}\nTask: task-${index}\n\n${"output line\n".repeat(20)}`;

const heapUsed = () =>
	v8
		.getHeapSpaceStatistics()
		.filter((space) => !/code|trusted/.test(space.space_name))
		.reduce((sum, space) => sum + space.space_used_size, 0);

test("rows the host drew long ago do not each keep a renderer in the engine (#7111)", async () => {
	const { render, drawn, drawnIds } = engine();
	const ids = (from: number, to: number) => Array.from({ length: to - from }, (_, index) => `row_${from + index}`);
	const warm = ids(0, 300);
	for (const id of warm) render(id, notice(Number(id.slice(4))));
	await drawn(warm);
	await collectGarbage();
	const before = heapUsed();
	const more = ids(300, 2_300);
	for (const id of more) render(id, notice(Number(id.slice(4))));
	await drawn(more);
	drawnIds.clear();
	await collectGarbage();
	const perRow = (heapUsed() - before) / more.length;
	assert.ok(perRow < 1_000, `${Math.round(perRow)} bytes kept per row drawn`);
});

test("a row asked for again after the engine let its renderer go is drawn as before", async () => {
	const { frames, drawnIds, render, drawn } = engine(new Set(["first"]));
	render("first", notice(0));
	await drawn(["first"]);
	const firstFrame = frames.get("first");
	const others = Array.from({ length: 1_000 }, (_, index) => `other_${index}`);
	for (const id of others) render(id, notice(index(id)));
	await drawn(others);
	frames.delete("first");
	drawnIds.delete("first");
	render("first", notice(0));
	await drawn(["first"]);
	assert.deepEqual(frames.get("first"), firstFrame);
});

function index(id: string): number {
	return Number(id.slice(id.indexOf("_") + 1));
}

test("a renderer registered after a row's renderer went makes the host draw that row again (#7111)", async () => {
	const { invalidated, render, drawn, registerRenderer } = engine();
	const ids = Array.from({ length: 201 }, (_, index) => `row_${index}`);
	for (const id of ids) render(id, notice(index(id)));
	await drawn(ids);
	invalidated.clear();
	registerRenderer(() => undefined);
	// The host keeps each row's last frame and asks again only for a row it was told changed.
	assert.equal(invalidated.get("row_200"), true, "a row that keeps its renderer");
	assert.equal(invalidated.get("row_0"), true, "the row drawn longest ago, whose renderer went");
});
