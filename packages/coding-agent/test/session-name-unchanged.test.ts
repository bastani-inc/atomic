import assert from "node:assert/strict";
import { test } from "vitest";
import type { ExtensionFactory } from "../src/core/extensions/types.ts";
import { createHarness } from "./suite/harness.ts";

const sessionInfoNames = (entries: readonly { type: string; name?: string }[]) =>
	entries.flatMap((entry) => (entry.type === "session_info" ? [entry.name] : []));

test("naming a session what it is already called saves nothing and fires no change (#7133)", async () => {
	const harness = await createHarness();
	try {
		await harness.session.setSessionName("worker one");
		await harness.session.setSessionName("worker one");
		await harness.session.setSessionName("  worker one  ");
		await harness.session.setSessionName("worker two");

		assert.deepEqual(sessionInfoNames(harness.sessionManager.getEntries()), ["worker one", "worker two"]);
		assert.deepEqual(
			harness.eventsOfType("session_info_changed").map((event) => event.name),
			["worker one", "worker two"],
		);
		assert.equal(harness.sessionManager.getSessionName(), "worker two");
	} finally {
		await harness.cleanup();
	}
});

test("two extensions that give a starting session the same name save it once (#7133)", async () => {
	const nameAtStart: ExtensionFactory = (atomic) => {
		atomic.on("session_start", async () => {
			await atomic.setSessionName("subagent-review-1");
		});
	};
	const harness = await createHarness({ extensionFactories: [nameAtStart, nameAtStart] });
	try {
		await harness.session.bindExtensions({});

		assert.deepEqual(sessionInfoNames(harness.sessionManager.getEntries()), ["subagent-review-1"]);
		assert.equal(harness.eventsOfType("session_info_changed").length, 1);
	} finally {
		await harness.cleanup();
	}
});
