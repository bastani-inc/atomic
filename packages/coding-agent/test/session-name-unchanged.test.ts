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

test("a rename overlapping a restore of the current name ends on the restored name (#7133)", async () => {
	const harness = await createHarness();
	try {
		await harness.session.setSessionName("alpha");
		const rename = harness.session.setSessionName("beta");
		const restore = harness.session.setSessionName("alpha");
		await Promise.all([rename, restore]);

		assert.equal(harness.sessionManager.getSessionName(), "alpha");
		assert.deepEqual(sessionInfoNames(harness.sessionManager.getEntries()), ["alpha", "beta", "alpha"]);
		assert.deepEqual(
			harness.eventsOfType("session_info_changed").map((event) => event.name),
			["alpha", "beta", "alpha"],
		);
	} finally {
		await harness.cleanup();
	}
});

test("overlapping renames end on the name set last and save each change once (#7133)", async () => {
	// A seeded walk over bursts of overlapping calls drawn from three names.
	let seed = 7133;
	const next = () => {
		seed = (seed * 1103515245 + 12345) % 2 ** 31;
		return seed;
	};
	const names = ["alpha", "beta", " alpha "];
	for (let round = 0; round < 40; round++) {
		const harness = await createHarness();
		try {
			const calls = Array.from({ length: 1 + (next() % 5) }, () => names[next() % names.length]!);
			await Promise.all(calls.map((name) => harness.session.setSessionName(name)));

			const saved = sessionInfoNames(harness.sessionManager.getEntries());
			const expected = calls
				.map((name) => name.trim())
				.filter((name, index, trimmed) => index === 0 || name !== trimmed[index - 1]);
			assert.deepEqual(saved, expected, JSON.stringify(calls));
			assert.equal(harness.sessionManager.getSessionName(), calls.at(-1)!.trim());
			assert.deepEqual(
				harness.eventsOfType("session_info_changed").map((event) => event.name),
				expected,
			);
		} finally {
			await harness.cleanup();
		}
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
