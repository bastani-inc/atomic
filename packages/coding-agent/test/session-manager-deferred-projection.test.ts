/**
 * A projection deferred with `SessionManager.deferBranchProjection` shows the branch as it was when it was deferred,
 * and keeps nothing the session appended later alive once a compaction retires those entries.
 */
import assert from "node:assert/strict";
import v8 from "node:v8";
import vm from "node:vm";
import { test } from "vitest";
import type { VerbatimCompactionDetails } from "../src/core/compaction/index.ts";
import { SessionManager } from "../src/core/session-manager.ts";

function resolveCollect(): () => void {
	const existing = (globalThis as { gc?: () => void }).gc;
	if (typeof existing === "function") return existing;
	v8.setFlagsFromString("--expose-gc");
	try {
		return vm.runInNewContext("gc") as () => void;
	} finally {
		v8.setFlagsFromString("--no-expose-gc");
	}
}
const collect = resolveCollect();

async function settle(): Promise<void> {
	for (let round = 0; round < 6; round++) {
		await new Promise((resolve) => setTimeout(resolve, 10));
		collect();
	}
}

const details: VerbatimCompactionDetails = {
	strategy: "verbatim-lines",
	promptVersion: 3,
	parameters: { compression_ratio: 0.5, preserve_recent: 2, query: "test" },
	stats: {
		linesBefore: 2,
		linesDeleted: 2,
		linesKept: 0,
		rangeCount: 1,
		tokensBefore: 100,
		tokensAfter: 10,
		percentReduction: 90,
	},
	rung: "planned",
};

/** A weak reference to the entry `id`, made in its own frame so no local of the caller keeps the entry. */
function weakEntry(manager: SessionManager, id: string): WeakRef<object> {
	const entry = manager.getEntries().find((candidate) => candidate.id === id);
	assert.ok(entry, `entry ${id} is in the session`);
	return new WeakRef(entry);
}

test("a deferred projection shows the branch it was deferred at, and keeps no later entry a compaction retired", async () => {
	const manager = SessionManager.inMemory();
	await manager.appendMessage({ role: "user", content: "EARLY-PROMPT", timestamp: 1 });
	const project = manager.deferBranchProjection();
	const laterId = await manager.appendMessage({ role: "user", content: "LATER-PROMPT", timestamp: 2 });
	const later = weakEntry(manager, laterId);
	await manager.appendCompaction("[User]: handoff", null, 100, details);
	assert.ok(!manager.getEntries().some((entry) => entry.id === laterId), "the compaction retired the later entry");

	await settle();

	assert.equal(later.deref(), undefined, "the deferred projection keeps the retired later entry alive");
	const shown = JSON.stringify(project().messages);
	assert.match(shown, /EARLY-PROMPT/);
	assert.doesNotMatch(shown, /LATER-PROMPT|handoff/);
});
