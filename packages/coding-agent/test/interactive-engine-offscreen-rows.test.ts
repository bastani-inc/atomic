import assert from "node:assert/strict";
import { WindowedContainer } from "@bastani/atomic-tui";
import { test } from "vitest";
import type { IsolatedInteractiveRuntime } from "../src/modes/interactive-engine/isolated-runtime.js";
import type { InteractiveEngineCommand, InteractiveEngineMessage } from "../src/modes/interactive-engine/protocol.js";
import { RemoteToolExecutionComponent } from "../src/modes/interactive-engine/remote-renderer.js";

/** An engine that records render requests and answers them, or reports rows changed, when the test says so. */
function engine() {
	const listeners = new Set<(message: InteractiveEngineMessage) => void>();
	const requests: Extract<InteractiveEngineCommand, { type: "engine_tool_render" }>[] = [];
	const runtime = {
		onEngineMessage(listener: (message: InteractiveEngineMessage) => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		sendEngineCommand(command: InteractiveEngineCommand) {
			if (command.type === "engine_tool_render") requests.push(command);
		},
	} as unknown as IsolatedInteractiveRuntime;
	const send = (message: InteractiveEngineMessage) => {
		for (const listener of [...listeners]) listener(message);
	};
	return {
		runtime,
		requests,
		answerAll() {
			for (const request of requests.splice(0))
				send({
					type: "engine_custom_frame",
					componentId: request.componentId,
					requestId: request.requestId,
					lines: ["", `card ${request.toolCallId}`, "  working 1s"],
				});
		},
		changed(componentId: string) {
			send({ type: "engine_custom_invalidate", componentId });
		},
	};
}

function rowIds(requests: readonly { toolCallId: string }[]): string[] {
	return requests.map((request) => request.toolCallId).sort();
}

test("a row the engine reports changed is laid out from its last frame while out of view, and asked for when drawn", () => {
	const fake = engine();
	const row = new RemoteToolExecutionComponent("bash", "call_1", { command: "ls" }, {}, fake.runtime, () => {});
	assert.equal(row.renderOffscreen(80), undefined, "no frame yet");
	row.render(80);
	const componentId = fake.requests[0]!.componentId;
	fake.answerAll();
	fake.changed(componentId);
	assert.deepEqual(row.renderOffscreen(80), ["", "card call_1", "  working 1s"]);
	assert.equal(fake.requests.length, 0, "laying the row out asks the engine for nothing");
	assert.equal(row.renderOffscreen(100), undefined, "a frame for another width is not a layout for this one");
	row.render(80);
	assert.equal(fake.requests.length, 1, "drawing the row asks for its new frame");
});

test("the transcript's background sweep asks the engine again only for changed rows in view", async () => {
	const fake = engine();
	const container = new WindowedContainer();
	const rows = Array.from(
		{ length: 120 },
		(_, index) =>
			new RemoteToolExecutionComponent(
				"bash",
				`call_${String(index).padStart(3, "0")}`,
				{},
				{},
				fake.runtime,
				() => {},
			),
	);
	for (const row of rows) container.addChild(row);
	const request = { width: 80, height: 20, top: 0, followEnd: true, requestRender() {} };
	container.layoutWindow(request);
	container.settleRows();
	fake.answerAll();
	container.layoutWindow(request);
	// Every row changes, as the clocks of 120 working subagents do every second.
	const ids = [...new Set(fake.requests.map((sent) => sent.componentId))];
	assert.equal(ids.length, 0);
	const componentIds = rows.map((row) => (row as unknown as { componentId: string }).componentId);
	for (const componentId of componentIds) fake.changed(componentId);
	container.layoutWindow(request);
	const inView = rowIds(fake.requests);
	assert.ok(inView.length > 0 && inView.length < 20, `${inView.length} rows in view asked for their frames`);
	// Let a full background sweep run over every row out of view.
	await new Promise((resolve) => setTimeout(resolve, 1_300));
	for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(rowIds(fake.requests), inView, "rows out of view were not asked for again");
});
