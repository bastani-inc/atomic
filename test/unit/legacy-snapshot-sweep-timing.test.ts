import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import type { AgentSessionInternalSurface } from "../../packages/coding-agent/src/core/agent-session-methods.js";
import type { LegacySqlSweepResult } from "../../packages/coding-agent/src/core/snapshots/legacy-cleanup.js";
import {
	cancelPendingLegacySweep,
	runLegacySweepAfterFirstPrompt,
	setLegacyBackgroundSweepTimingForTesting,
} from "../../packages/coding-agent/src/core/snapshots/legacy-sweep-scheduler.js";
import type { SessionStore } from "../../packages/coding-agent/src/core/storage/session/types.js";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

interface RecordingStore {
	readonly store: SessionStore;
	/** When each background pass started, by `Date.now()`, and what it was asked. */
	readonly passes: { readonly at: number; readonly options: unknown }[];
}

function recordingStore(): RecordingStore {
	const passes: RecordingStore["passes"] = [];
	const store = {
		sweepLegacyBackground: async (options: unknown): Promise<LegacySqlSweepResult> => {
			passes.push({ at: Date.now(), options });
			return { tombstonedEntries: 0, sessionsTouched: 0, deletedBlobs: 0, done: true };
		},
	} as unknown as SessionStore;
	return { store, passes };
}

/** A persisted session of `store` whose own sweep finds nothing; each one starts the clearing once. */
function sessionOf(store: SessionStore): AgentSessionInternalSurface {
	return {
		_disposed: false,
		sessionManager: {
			isPersisted: () => true,
			sweepLegacySnapshots: async () => undefined,
			getSessionId: () => "session",
			getSessionStore: () => store,
		},
	} as unknown as AgentSessionInternalSurface;
}

const started: AgentSessionInternalSurface[] = [];

function startClearing(store: SessionStore): void {
	const session = sessionOf(store);
	started.push(session);
	runLegacySweepAfterFirstPrompt(session);
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
	// The shipped timing: a pass 5 seconds after a first prompt, and at most one pass per 15 minutes.
	setLegacyBackgroundSweepTimingForTesting({});
});

afterEach(async () => {
	for (const session of started.splice(0)) await cancelPendingLegacySweep(session);
	vi.useRealTimers();
});

describe("when the background clearing of pre-0.11 snapshot entries runs", () => {
	test("a pass asked for a minute after one started runs 15 minutes after that one started, not later", async () => {
		const { store, passes } = recordingStore();
		startClearing(store);
		await vi.advanceTimersByTimeAsync(5_000);
		assert.equal(passes.length, 1, "the first pass runs 5 seconds after the first prompt");

		await vi.advanceTimersByTimeAsync(MINUTE_MS);
		startClearing(store);
		await vi.advanceTimersByTimeAsync(14 * MINUTE_MS - 1);
		assert.equal(passes.length, 1, "no second pass within 15 minutes of the first");
		await vi.advanceTimersByTimeAsync(1);

		assert.equal(passes.length, 2);
		assert.equal(passes[1]!.at - passes[0]!.at, 15 * MINUTE_MS);
	});

	test("a background pass asks the store to clear only entries that have been quiet for a day", async () => {
		const { store, passes } = recordingStore();
		startClearing(store);
		await vi.advanceTimersByTimeAsync(5_000);

		assert.deepEqual(
			passes.map((pass) => pass.options),
			[{ quietWindowMs: DAY_MS }],
		);
	});

	test("a store that has no background clearing gets no pass and no timer", async () => {
		startClearing({} as SessionStore);
		await vi.advanceTimersByTimeAsync(0);

		assert.equal(vi.getTimerCount(), 0);
	});
});
