import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test, vi } from "vitest";
import type { ExtensionAPI } from "../src/core/extensions/types.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { JsonlSessionStore } from "../src/core/storage/session/jsonl-session-store.js";
import { createHarness, type Harness } from "./suite/harness.ts";

const harnesses: Harness[] = [];
const directories: string[] = [];

afterEach(async () => {
	while (harnesses.length > 0) await harnesses.pop()?.cleanup();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const SESSION_ID = "append-entries-session";

/** A session saved in a JSONL file, as an interactive session is, with an extension that keeps its API. */
async function extensionApi(): Promise<{
	atomic: ExtensionAPI;
	harness: Harness;
	reopen: () => Promise<SessionManager>;
}> {
	const directory = mkdtempSync(join(tmpdir(), "append-entries-"));
	directories.push(directory);
	const store = await JsonlSessionStore.open(directory, { exactDirectory: true });
	await store.create({ id: SESSION_ID, version: 4, createdAt: new Date().toISOString(), cwd: directory }, []);
	let captured: ExtensionAPI | undefined;
	const harness = await createHarness({
		sessionManager: await SessionManager.open(store, SESSION_ID),
		extensionFactories: [
			(atomic) => {
				captured = atomic;
			},
		],
	});
	harnesses.push(harness);
	await harness.session.bindExtensions({});
	assert.ok(captured);
	const reopen = async () =>
		SessionManager.open(await JsonlSessionStore.open(directory, { exactDirectory: true }), SESSION_ID);
	return { atomic: captured, harness, reopen };
}

function customEntries(manager: SessionManager): Array<{ customType: string; data: unknown }> {
	return manager
		.getEntries()
		.flatMap((entry) => (entry.type === "custom" ? [{ customType: entry.customType, data: entry.data }] : []));
}

test("appendEntries saves the entries along the branch in array order, in one write, and announces each", async () => {
	const { atomic, harness, reopen } = await extensionApi();
	const appendSpy = vi.spyOn(harness.sessionManager, "appendCustomEntries");
	await atomic.appendEntries([
		{ customType: "inbox", data: { n: 1 } },
		{ customType: "inbox", data: { n: 2 } },
		{ customType: "handled", data: { n: 3 } },
	]);
	const saved = [
		{ customType: "inbox", data: { n: 1 } },
		{ customType: "inbox", data: { n: 2 } },
		{ customType: "handled", data: { n: 3 } },
	];
	assert.deepEqual(customEntries(harness.sessionManager), saved);
	assert.deepEqual(customEntries(await reopen()), saved, "the session file has them once the promise resolves");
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
	const { atomic, harness, reopen } = await extensionApi();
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
	assert.deepEqual(customEntries(harness.sessionManager), []);
	assert.deepEqual(customEntries(await reopen()), [], "nothing of either batch reached the session file");
	assert.equal(harness.eventsOfType("entry_appended").length, 0);
});
