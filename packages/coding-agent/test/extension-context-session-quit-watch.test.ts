import assert from "node:assert/strict";
import type { ExtensionAPI, ExtensionContext } from "@bastani/atomic";
import { test, vi } from "vitest";
import { watchExtensionContextQuit } from "../src/core/extensions/runner-context.js";
import {
	abortSessionWork,
	armSessionQuitStops,
	onSessionQuit,
	watchSessionQuit,
} from "../src/core/session-lifecycle-work.js";
import { createHarness } from "./suite/harness.js";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.js";

test("an extension's quit watch runs as the session starts to quit, before it closes its tasks", async () => {
	let quits = 0;
	let atShutdown: number | undefined;
	const watcher = (atomic: ExtensionAPI) => {
		atomic.on("session_shutdown", (_event, _ctx: ExtensionContext) => {
			atShutdown = quits;
		});
	};
	const loader = createTestResourceLoader({ extensionsResult: await createTestExtensionsResult([watcher]) });
	const harness = await createHarness({ resourceLoader: loader });
	try {
		await harness.session.bindExtensions({});
		const ctx = harness.session.extensionRunner.createContext();
		assert.ok(
			watchExtensionContextQuit(ctx, () => quits++),
			"the context offers a watch for the session's quit",
		);
		let atTaskClose: number | undefined;
		const session = harness.session as unknown as { closeSessionTasks(): Promise<void> };
		const closeTasks = session.closeSessionTasks.bind(session);
		vi.spyOn(session, "closeSessionTasks").mockImplementation(async () => {
			atTaskClose = quits;
			return closeTasks();
		});

		await harness.session.dispose();

		assert.equal(atTaskClose, 1, "it ran before the session closed its tasks");
		assert.equal(atShutdown, 1, "and before its shutdown handlers ran");
		assert.equal(quits, 1);
	} finally {
		vi.restoreAllMocks();
		await harness.cleanup();
	}
});

test("a reload the host rejects doesn't run an extension's quit watch, and the quit after it still does", async () => {
	const loader = createTestResourceLoader({ extensionsResult: await createTestExtensionsResult([]) });
	loader.prepareReload = async () => {
		throw new Error("candidate rejected");
	};
	const harness = await createHarness({ resourceLoader: loader });
	try {
		await harness.session.bindExtensions({});
		const ctx = harness.session.extensionRunner.createContext();
		let quits = 0;
		watchExtensionContextQuit(ctx, () => quits++);
		await assert.rejects(harness.session.reload(), /candidate rejected/);
		assert.equal(quits, 0);

		await harness.session.dispose();

		assert.equal(quits, 1, "the quit after the rejected reload runs the watch made before it");
	} finally {
		await harness.cleanup();
	}
});

test("a quit watch made after the quit began runs at once, and an unregistered one never runs", async () => {
	const harness = await createHarness({});
	try {
		await harness.session.bindExtensions({});
		const ctx = harness.session.extensionRunner.createContext();
		let unregistered = 0;
		watchExtensionContextQuit(ctx, () => unregistered++)?.();
		await harness.session.dispose();
		let late = 0;
		watchExtensionContextQuit(ctx, () => late++);
		assert.equal(unregistered, 0);
		assert.equal(late, 1);
	} finally {
		await harness.cleanup();
	}
});

test("a quit watch another watch unregisters as the quit runs them doesn't run", () => {
	const session = {};
	const ran: string[] = [];
	let stopB: () => void = () => {};
	watchSessionQuit(session, () => {
		ran.push("a");
		stopB();
	});
	stopB = watchSessionQuit(session, () => ran.push("b"));

	abortSessionWork(session, true);

	assert.deepEqual(ran, ["a"]);
});

test("a quit watch that throws doesn't keep the other watches or the quit's stops from running, and the quit reports it", () => {
	const session = {};
	const ran: string[] = [];
	watchSessionQuit(session, () => {
		throw new Error("watch failed");
	});
	watchSessionQuit(session, () => ran.push("watch"));
	armSessionQuitStops(session);
	onSessionQuit(session, () => ran.push("stop"));

	assert.throws(
		() => abortSessionWork(session, true),
		(error: unknown) => error instanceof AggregateError && /watch failed/.test(String(error.errors[0])),
	);
	assert.deepEqual(ran, ["watch", "stop"]);
});

test("a quit stop that throws doesn't keep the later stops from running, and the quit reports it with the watches' failures", () => {
	const session = {};
	const ran: string[] = [];
	watchSessionQuit(session, () => {
		throw new Error("watch failed");
	});
	armSessionQuitStops(session);
	onSessionQuit(session, () => {
		throw new Error("stop failed");
	});
	onSessionQuit(session, () => ran.push("later stop"));

	assert.throws(
		() => abortSessionWork(session, true),
		(error: unknown) =>
			error instanceof AggregateError &&
			error.errors.map(String).join(" ").includes("watch failed") &&
			error.errors.map(String).join(" ").includes("stop failed"),
	);
	assert.deepEqual(ran, ["later stop"]);
});
