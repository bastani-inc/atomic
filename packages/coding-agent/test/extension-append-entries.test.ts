import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

const harnesses: Harness[] = [];

afterEach(async () => {
	while (harnesses.length > 0) await harnesses.pop()?.cleanup();
});

async function extensionApi(): Promise<{ atomic: ExtensionAPI; harness: Harness }> {
	let captured: ExtensionAPI | undefined;
	const harness = await createHarness({
		extensionFactories: [
			(atomic) => {
				captured = atomic;
			},
		],
	});
	harnesses.push(harness);
	await harness.session.bindExtensions({});
	assert.ok(captured);
	return { atomic: captured, harness };
}

function customEntries(harness: Harness): Array<{ customType: string; data: unknown }> {
	return harness.sessionManager
		.getEntries()
		.flatMap((entry) => (entry.type === "custom" ? [{ customType: entry.customType, data: entry.data }] : []));
}

test("appendEntries saves the entries along the branch in array order, in one write, and announces each", async () => {
	const { atomic, harness } = await extensionApi();
	const appendSpy = vi.spyOn(harness.sessionManager, "appendCustomEntries");
	await atomic.appendEntries([
		{ customType: "inbox", data: { n: 1 } },
		{ customType: "inbox", data: { n: 2 } },
		{ customType: "handled", data: { n: 3 } },
	]);
	assert.deepEqual(customEntries(harness), [
		{ customType: "inbox", data: { n: 1 } },
		{ customType: "inbox", data: { n: 2 } },
		{ customType: "handled", data: { n: 3 } },
	]);
	assert.equal(appendSpy.mock.calls.length, 1, "one session write for the whole batch");
	const entries = harness.sessionManager.getEntries();
	assert.equal(entries.at(-2)?.parentId, entries.at(-3)?.id, "each entry follows the one before it");
	assert.equal(entries.at(-1)?.parentId, entries.at(-2)?.id);
	assert.deepEqual(
		harness.eventsOfType("entry_appended").map(({ entry }) => (entry.type === "custom" ? entry.data : undefined)),
		[{ n: 1 }, { n: 2 }, { n: 3 }],
	);
});

test("appendEntries keeps none of the entries when the write fails, and none when one has no string customType", async () => {
	const { atomic, harness } = await extensionApi();
	vi.spyOn(harness.sessionManager.getSessionStore(), "append").mockRejectedValueOnce(new Error("disk full"));
	await assert.rejects(
		atomic.appendEntries([
			{ customType: "inbox", data: { n: 1 } },
			{ customType: "inbox", data: { n: 2 } },
		]),
		/disk full/,
	);
	await assert.rejects(
		atomic.appendEntries([
			{ customType: "inbox", data: { n: 3 } },
			{ customType: 7 as never, data: { n: 4 } },
		]),
		TypeError,
	);
	assert.deepEqual(customEntries(harness), []);
	assert.equal(harness.eventsOfType("entry_appended").length, 0);
});
