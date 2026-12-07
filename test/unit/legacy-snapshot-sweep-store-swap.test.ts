import assert from "node:assert/strict";
import { join } from "node:path";
import { SessionManager } from "@bastani/atomic";
import { afterEach, test } from "vitest";
import type { LegacySqlSweepResult } from "../../packages/coding-agent/src/core/snapshots/legacy-cleanup.js";
import { JsonlSessionStore } from "../../packages/coding-agent/src/core/storage/session/jsonl-session-store.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A JSONL store that records, as `<name>:<session id>`, each session the pre-0.11.0 snapshot entry sweep is asked for. */
async function recordingStore(root: string, name: string, sweeps: string[]): Promise<JsonlSessionStore> {
	const store = await JsonlSessionStore.open(join(root, name), { exactDirectory: true });
	cleanups.push(() => store.close());
	store.sweepLegacySession = async (sessionId: string): Promise<LegacySqlSweepResult> => {
		sweeps.push(`${name}:${sessionId}`);
		return { tombstonedEntries: 0, sessionsTouched: 0, deletedBlobs: 0 };
	};
	return store;
}

test("a legacy snapshot sweep queued behind a store change sweeps the store the session moved to", async () => {
	const root = makeTempDirectory("atomic-legacy-sweep-store-swap-");
	cleanups.push(() => removeTempDirectory(root));
	const sweeps: string[] = [];
	const first = await recordingStore(root, "first", sweeps);
	const second = await recordingStore(root, "second", sweeps);
	const manager = await SessionManager.create(first, root);
	await manager.appendMessage({ role: "user", content: "hello", timestamp: 1 });
	assert.equal(manager.isPersisted(), true);

	const moved = manager.rebindStore(second, false);
	const swept = manager.sweepLegacySnapshots();
	await moved;
	await swept;

	assert.deepEqual(sweeps, [`second:${manager.getSessionId()}`]);
});
