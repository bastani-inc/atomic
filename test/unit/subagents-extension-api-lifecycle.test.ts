import assert from "node:assert/strict";
import type { ExtensionAPI, ExtensionContext, ExtensionHandler, SessionShutdownEvent } from "@bastani/atomic";
import { test } from "vitest";
import registerSubagentExtension from "../../packages/subagents/src/extension/index.js";
import { INTERCOM_CONNECTED_EVENT } from "../../packages/subagents/src/intercom/own-intercom-session.js";
import { SUBAGENT_COMPLETE_EVENT } from "../../packages/subagents/src/shared/types.js";
import {
	buildSlashInitialResult,
	getSlashRenderableSnapshot,
} from "../../packages/subagents/src/slash/slash-live-state.js";

class TestEventBus {
	private readonly handlers = new Map<string, Set<(payload: object) => void>>();

	constructor(private readonly ineffectiveUnsubscribe = false) {}

	on(event: string, handler: (payload: object) => void): () => void {
		const handlers = this.handlers.get(event) ?? new Set<(payload: object) => void>();
		handlers.add(handler);
		this.handlers.set(event, handlers);
		return () => {
			if (!this.ineffectiveUnsubscribe) handlers.delete(handler);
		};
	}

	emit(event: string, payload: object): void {
		for (const handler of [...(this.handlers.get(event) ?? [])]) handler(payload);
	}

	count(event: string): number {
		return this.handlers.get(event)?.size ?? 0;
	}

	totalCount(): number {
		return [...this.handlers.values()].reduce((total, handlers) => total + handlers.size, 0);
	}
}

interface TestApi {
	pi: ExtensionAPI;
	events: TestEventBus;
	messages: Array<{ customType?: string; content: string }>;
}

function makeApi(ineffectiveUnsubscribe = false): TestApi {
	const events = new TestEventBus(ineffectiveUnsubscribe);
	const messages: TestApi["messages"] = [];
	const atomic = {
		events,
		sendMessage(message: { customType?: string; content: string }) {
			messages.push(message);
		},
	} as unknown as ExtensionAPI;
	return { pi: atomic, events, messages };
}

interface ExtensionHarness extends TestApi {
	shutdownHandlers: Array<ExtensionHandler<SessionShutdownEvent>>;
	shutdown: (index: number, reason?: SessionShutdownEvent["reason"]) => Promise<void>;
}

function makeExtensionHarness(): ExtensionHarness {
	const base = makeApi();
	const shutdownHandlers: ExtensionHarness["shutdownHandlers"] = [];
	const ctx = { sessionManager: { getSessionId: () => "test-owner" } } as ExtensionContext;
	Object.assign(base.pi, {
		registerTool: () => {},
		registerCommand: () => {},
		registerMessageRenderer: () => {},
		on(event: string, handler: ExtensionHandler<SessionShutdownEvent>) {
			if (event === "session_shutdown") shutdownHandlers.push(handler);
		},
	});
	return {
		...base,
		shutdownHandlers,
		async shutdown(index, reason = "quit") {
			const handler = shutdownHandlers[index];
			assert.ok(handler);
			await handler({ type: "session_shutdown", reason }, ctx);
		},
	};
}

test("cleans up the subagent extension even if its shutdown event is missing (#6898)", async () => {
	const harness = makeExtensionHarness();
	registerSubagentExtension(harness.pi);
	assert.equal(harness.events.count(INTERCOM_CONNECTED_EVENT), 1);
	const handler = harness.shutdownHandlers[0];
	assert.ok(handler);
	await Reflect.apply(handler, undefined, []);
	assert.equal(harness.events.count(INTERCOM_CONNECTED_EVENT), 0);
});

test("the full extension tracks its own Intercom connection until its API shuts down (#5341)", async () => {
	const parent = makeExtensionHarness();
	const stage = makeExtensionHarness();
	registerSubagentExtension(parent.pi);
	registerSubagentExtension(stage.pi);
	assert.equal(parent.events.count(INTERCOM_CONNECTED_EVENT), 1);
	assert.equal(stage.events.count(INTERCOM_CONNECTED_EVENT), 1);
	await stage.shutdown(0);
	assert.equal(stage.events.count(INTERCOM_CONNECTED_EVENT), 0);
	assert.equal(parent.events.count(INTERCOM_CONNECTED_EVENT), 1);
	await parent.shutdown(0);
	assert.equal(parent.events.count(INTERCOM_CONNECTED_EVENT), 0);
});

test("full extension wiring keeps parent handlers alive across stage shutdown and reload", async () => {
	const parent = makeExtensionHarness();
	const stage = makeExtensionHarness();
	registerSubagentExtension(parent.pi);
	registerSubagentExtension(stage.pi);
	assert.equal(parent.events.count(SUBAGENT_COMPLETE_EVENT), 1, "parent owns notify handler");
	assert.equal(stage.events.count(SUBAGENT_COMPLETE_EVENT), 1, "stage owns independent notify handler");
	const parentSlash = buildSlashInitialResult("shared-request", { agent: "worker", task: "parent task" }, parent.pi);
	buildSlashInitialResult("shared-request", { agent: "worker", task: "stage task" }, stage.pi);

	await stage.shutdown(0);
	assert.equal(stage.events.count(SUBAGENT_COMPLETE_EVENT), 0);
	assert.equal(parent.events.count(SUBAGENT_COMPLETE_EVENT), 1, "stage shutdown must preserve parent handlers");
	assert.equal(
		getSlashRenderableSnapshot(parentSlash, parent.pi).result.details.results[0]?.task,
		"parent task",
		"stage shutdown must preserve the parent slash snapshot store",
	);

	registerSubagentExtension(parent.pi);
	assert.equal(
		parent.events.count(SUBAGENT_COMPLETE_EVENT),
		1,
		"same-API reload replaces rather than duplicates handlers",
	);
	await parent.shutdown(0, "reload");
	assert.equal(parent.events.count(SUBAGENT_COMPLETE_EVENT), 1, "stale shutdown cannot tear down the replacement");
	parent.events.emit(SUBAGENT_COMPLETE_EVENT, {
		id: "full-extension-result",
		agent: "worker",
		success: true,
		summary: "done",
		timestamp: Date.now(),
	});
	assert.equal(parent.messages.length, 1);
	await parent.shutdown(1);
	assert.equal(parent.events.count(SUBAGENT_COMPLETE_EVENT), 0);
});
