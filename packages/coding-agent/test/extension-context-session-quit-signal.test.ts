import assert from "node:assert/strict";
import type { ExtensionAPI, ExtensionContext } from "@bastani/atomic";
import { test, vi } from "vitest";
import { getExtensionContextQuitSignal } from "../src/core/extensions/runner-context.js";
import { createHarness } from "./suite/harness.js";
import { createTestExtensionsResult, createTestResourceLoader } from "./utilities.js";

test("an extension's session quit signal aborts as the session starts to quit, before it closes its tasks", async () => {
	let atShutdown: boolean | undefined;
	const watcher = (atomic: ExtensionAPI) => {
		atomic.on("session_shutdown", (_event, ctx: ExtensionContext) => {
			atShutdown = getExtensionContextQuitSignal(ctx)?.aborted;
		});
	};
	const loader = createTestResourceLoader({ extensionsResult: await createTestExtensionsResult([watcher]) });
	const harness = await createHarness({ resourceLoader: loader });
	try {
		await harness.session.bindExtensions({});
		const ctx = harness.session.extensionRunner.createContext();
		const quit = getExtensionContextQuitSignal(ctx);
		assert.ok(quit, "the context offers the session's quit signal");
		assert.equal(quit.aborted, false);
		let atTaskClose: boolean | undefined;
		const session = harness.session as unknown as { closeSessionTasks(): Promise<void> };
		const closeTasks = session.closeSessionTasks.bind(session);
		vi.spyOn(session, "closeSessionTasks").mockImplementation(async () => {
			atTaskClose = quit.aborted;
			return closeTasks();
		});

		await harness.session.dispose();

		assert.equal(atTaskClose, true, "aborted before the session closes its tasks");
		assert.equal(atShutdown, true, "and before its shutdown handlers run");
	} finally {
		vi.restoreAllMocks();
		await harness.cleanup();
	}
});

test("a reload doesn't abort an extension's session quit signal, and the quit after it aborts the one it reads then", async () => {
	const loader = createTestResourceLoader({ extensionsResult: await createTestExtensionsResult([]) });
	loader.prepareReload = async () => {
		throw new Error("candidate rejected");
	};
	const harness = await createHarness({ resourceLoader: loader });
	try {
		await harness.session.bindExtensions({});
		const ctx = harness.session.extensionRunner.createContext();
		assert.equal(getExtensionContextQuitSignal(ctx)?.aborted, false);
		await assert.rejects(harness.session.reload(), /candidate rejected/);
		const quit = getExtensionContextQuitSignal(ctx);
		assert.equal(quit?.aborted, false);

		await harness.session.dispose();

		assert.equal(quit?.aborted, true);
	} finally {
		await harness.cleanup();
	}
});
