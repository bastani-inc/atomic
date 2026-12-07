import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import type { VerbatimCompactionDetails } from "../../src/core/compaction/compaction-types.js";
import { SessionManager } from "../../src/core/session-manager.ts";
import { JsonlSessionStore } from "../../src/core/storage/session/jsonl-session-store.ts";
import { MemorySessionStore } from "../../src/core/storage/session/memory-session-store.ts";
import type { SessionStore } from "../../src/core/storage/session/types.ts";
import {
	pendingTaskCompletionIntents,
	type TaskCompletionEnvelope,
	TaskCompletionOutbox,
} from "../../src/core/tasks/completion.ts";
import { cleanups, directory, intent, sqlite } from "./tail-resume-histories.js";

const details: VerbatimCompactionDetails = {
	strategy: "verbatim-lines",
	promptVersion: 6,
	parameters: { compression_ratio: 0.5, preserve_recent: 2, query: "test" },
	stats: {
		linesBefore: 2,
		linesDeleted: 1,
		linesKept: 1,
		rangeCount: 1,
		tokensBefore: 100,
		tokensAfter: 50,
		percentReduction: 50,
	},
	rung: "planned",
};

const backends: Record<string, (dir: string) => Promise<SessionStore>> = {
	memory: async () => new MemorySessionStore(),
	jsonl: async (dir) => {
		const store = await JsonlSessionStore.open(join(dir, "jsonl"), { exactDirectory: true });
		cleanups.push(() => store.close());
		return store;
	},
	sqlite: async (dir) => (await sqlite(join(dir, "sessions.sqlite"))).store,
};

/** A small deterministic generator, so a failing seed replays the same history. */
function generator(seed: number): (below: number) => number {
	let state = seed >>> 0;
	return (below) => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * below);
	};
}

/**
 * A history of messages, completion intents and acknowledgements on several branches: the writer saves an intent or
 * acknowledges a completion at its leaf, continues from an earlier entry, or compacts its branch.
 */
async function randomHistory(manager: SessionManager, seed: number, steps: number): Promise<void> {
	const pick = generator(seed);
	for (let step = 0; step < steps; step++) {
		const roll = pick(100);
		const completion = `c${pick(4)}`;
		if (roll < 30) await manager.appendMessage({ role: "user", content: `m${step}`, timestamp: step });
		else if (roll < 52) await manager.appendCustomEntry("task-completion-intent", intent(completion, `t${step}`));
		else if (roll < 74) await manager.appendCustomEntry("task-completion-ack", { completionId: completion });
		else if (roll < 88) {
			const held = manager.getEntries();
			if (held.length > 0) await manager.recordBranch(held[pick(held.length)]!.id);
		} else {
			const kept = manager.getBranch().filter((entry) => entry.type === "message");
			if (kept.length > 0) await manager.appendCompaction("compacted", kept[pick(kept.length)]!.id, 100, details);
		}
	}
	await manager.appendMessage({ role: "user", content: "last", timestamp: steps });
}

const byCompletion = (envelopes: readonly TaskCompletionEnvelope[]) =>
	[...envelopes].sort((a, b) => a.completionId.localeCompare(b.completionId));

async function restoredAdmissions(manager: SessionManager): Promise<string[]> {
	const admitted: string[] = [];
	const outbox = new TaskCompletionOutbox(
		manager,
		() => true,
		async (envelope) => {
			admitted.push(envelope.completionId);
			return undefined;
		},
	);
	await outbox.flushRestored();
	return admitted.sort();
}

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

for (const [backendName, backend] of Object.entries(backends)) {
	describe(`${backendName} store: task completions after a tail open`, () => {
		test("are pending exactly as a whole read finds them, across branches and compactions", async () => {
			const store = await backend(await directory());
			for (let seed = 1; seed <= 25; seed++) {
				const writer = await SessionManager.create(store, "/project");
				await randomHistory(writer, seed, 40);
				const id = writer.getSessionId();
				const entries = [...(await store.load(id)).entries];
				const whole = byCompletion(pendingTaskCompletionIntents({ getEntries: () => entries }));
				const tail = await SessionManager.open(store, id, undefined, { history: "tail" });
				assert.deepEqual(byCompletion(pendingTaskCompletionIntents(tail)), whole, `tail, seed ${seed}`);
				assert.deepEqual(byCompletion(pendingTaskCompletionIntents(writer)), whole, `writer, seed ${seed}`);
				assert.deepEqual(
					await restoredAdmissions(tail),
					whole.map(({ completionId }) => completionId),
					`restored delivery, seed ${seed}`,
				);
			}
		}, 120_000);
	});
}
