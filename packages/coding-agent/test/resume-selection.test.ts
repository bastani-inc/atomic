/** Deterministic, sequence-ordered selection of restored task completions on session resume. */
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import type { TaskCompletionEnvelope } from "../src/core/tasks/completion.js";
import type { OwnerId, Sequence, TaskId } from "../src/core/tasks/contracts.js";
import {
	isOwnRestorableEnvelope,
	RESTORED_COMPLETION_MAX_AGE_MS,
	RESTORED_COMPLETION_MAX_DETAILED,
	type RestoredCompletionCandidate,
	restoredBatchCompletionKey,
	selectRestoredCompletions,
} from "../src/core/tasks/resume-selection.js";

function makeCandidate(
	seq: number,
	completionId: string,
	options: {
		launchedBy?: string;
		recipientSessionId?: string;
		entryTimestampMs?: number;
	} = {},
): RestoredCompletionCandidate {
	const envelope: TaskCompletionEnvelope = {
		completionId,
		ownerId: "owner-1-0" as OwnerId,
		taskId: `task-1-0-${seq}` as TaskId,
		terminalSequence: String(seq) as Sequence,
		result: { kind: "completed", exitCode: 0 },
		display: false,
		taskKind: "command",
		...(options.launchedBy === undefined ? {} : { launchedBy: options.launchedBy }),
		...(options.recipientSessionId === undefined ? {} : { recipientSessionId: options.recipientSessionId }),
	};
	return {
		seq,
		completionId,
		envelope,
		...(options.entryTimestampMs === undefined ? {} : { entryTimestampMs: options.entryTimestampMs }),
	};
}

function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = Math.imul(state ^ (state >>> 15), 1 | state);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

describe("selectRestoredCompletions", () => {
	test("exhaustive ownership and suppression matrix across all 192 combinations", () => {
		const ownSessionId = "session-own";
		const nowMs = 1_700_000_000_000;
		let checked = 0;

		for (const launchedBy of [undefined, "child-1"]) {
			for (const recipientSessionId of [undefined, ownSessionId, "session-other"]) {
				for (const isForkedSession of [false, true]) {
					for (const alreadyShown of [false, true]) {
						for (const returnedByTool of [false, true]) {
							for (const replaced of [false, true]) {
								for (const coveredByOmittedSeq of [false, true]) {
									checked += 1;
									const id = `c-${checked}`;
									const cand = makeCandidate(10, id, {
										launchedBy,
										recipientSessionId,
										entryTimestampMs: nowMs - 1_000,
									});

									const own =
										launchedBy === undefined &&
										(recipientSessionId !== undefined
											? recipientSessionId === ownSessionId
											: !isForkedSession);
									assert.equal(isOwnRestorableEnvelope(cand.envelope, ownSessionId, isForkedSession), own);

									const res = selectRestoredCompletions({
										ownSessionId,
										isForkedSession,
										candidates: [cand],
										alreadyShownIds: alreadyShown ? new Set([id]) : new Set(),
										returnedByToolIds: returnedByTool ? new Set([id]) : new Set(),
										replacedIds: replaced ? new Set([id]) : new Set(),
										...(coveredByOmittedSeq
											? { omittedRanges: [{ throughSeq: 10, excludedIds: new Set<string>() }] }
											: {}),
										nowMs,
									});

									if (!own) {
										assert.deepEqual(res.ignoredForeignIds, [id]);
										assert.equal(res.silentAckIds.length, 0);
										assert.equal(res.detailed.length, 0);
										assert.equal(res.omitted.length, 0);
									} else if (alreadyShown || returnedByTool || replaced || coveredByOmittedSeq) {
										assert.deepEqual(res.silentAckIds, [id]);
										assert.equal(res.ignoredForeignIds.length, 0);
										assert.equal(res.detailed.length, 0);
										assert.equal(res.omitted.length, 0);
									} else {
										assert.deepEqual(
											res.detailed.map((item) => item.completionId),
											[id],
										);
										assert.equal(res.omitted.length, 0);
										assert.equal(res.silentAckIds.length, 0);
										assert.equal(res.ignoredForeignIds.length, 0);
									}
								}
							}
						}
					}
				}
			}
		}

		assert.equal(checked, 192);
	});

	test("causal prefix expiry keeps later sequence items fresh when wall clock jumps backwards between writes", () => {
		const nowMs = 10_000_000;
		const maxAgeMs = 1_000;
		const candidates = [
			// Truly old prefix item -> expires into omitted
			makeCandidate(10, "old-1", { recipientSessionId: "s1", entryTimestampMs: nowMs - 50_000 }),
			// Fresh item at seq 20 -> starts the causal fresh suffix
			makeCandidate(20, "fresh-2", { recipientSessionId: "s1", entryTimestampMs: nowMs - 200 }),
			// Written causally AFTER seq 20, but wall clock stepped backwards 48h -> must NOT expire!
			makeCandidate(30, "clock-stepped-3", { recipientSessionId: "s1", entryTimestampMs: nowMs - 48 * 3600 * 1000 }),
			// Written causally AFTER seq 30 with wall clock in the future -> age is clamped to 0, stays fresh
			makeCandidate(40, "future-clock-4", { recipientSessionId: "s1", entryTimestampMs: nowMs + 999_999 }),
		];

		const res = selectRestoredCompletions({
			ownSessionId: "s1",
			isForkedSession: false,
			candidates: [candidates[3]!, candidates[1]!, candidates[0]!, candidates[2]!], // deliberately shuffled
			alreadyShownIds: new Set(),
			returnedByToolIds: new Set(),
			replacedIds: new Set(),
			maxDetailed: 10,
			maxAgeMs,
			nowMs,
		});

		assert.deepEqual(
			res.omitted.map((c) => c.completionId),
			["old-1"],
		);
		assert.deepEqual(
			res.detailed.map((c) => c.completionId),
			["fresh-2", "clock-stepped-3", "future-clock-4"],
		);
		assert.equal(res.omittedThroughSeq, 10);
		assert.ok(res.detailed.every((d) => d.seq > res.omittedThroughSeq!));
	});

	test("handles duplicate completionIds (keeping highest seq), maxDetailed = 0, and non-finite timestamps", () => {
		const nowMs = 5_000_000;
		const res = selectRestoredCompletions({
			ownSessionId: "s1",
			isForkedSession: false,
			candidates: [
				makeCandidate(5, "dup-1", { recipientSessionId: "s1", entryTimestampMs: Number.NaN }),
				makeCandidate(25, "dup-1", { recipientSessionId: "s1", entryTimestampMs: nowMs - 10 }),
				makeCandidate(15, "item-2", { recipientSessionId: "s1", entryTimestampMs: Number.POSITIVE_INFINITY }),
			],
			alreadyShownIds: new Set(),
			returnedByToolIds: new Set(),
			replacedIds: new Set(),
			maxDetailed: 0,
			maxAgeMs: 1_000,
			nowMs,
		});

		assert.equal(res.detailed.length, 0);
		assert.deepEqual(
			res.omitted.map((c) => [c.completionId, c.seq]),
			[
				["item-2", 15],
				["dup-1", 25],
			],
		);
		assert.equal(res.omittedThroughSeq, 25);
		assert.equal(restoredBatchCompletionKey("s1", 25), "restored-completions:s1:25");
		assert.equal(RESTORED_COMPLETION_MAX_DETAILED, 10);
		assert.equal(RESTORED_COMPLETION_MAX_AGE_MS, 24 * 60 * 60 * 1000);
	});

	test("1,000 seeded random candidate histories preserve exact partition, bounds, ascending seq, and omittedThroughSeq ordering", () => {
		const rand = mulberry32(0x5eed1207);
		const ownSessionId = "s-own";

		for (let trial = 0; trial < 1_000; trial++) {
			const count = Math.floor(rand() * 35);
			const isForkedSession = rand() < 0.5;
			const maxDetailed = Math.floor(rand() * 14);
			const nowMs = 1_700_000_000_000;
			const maxAgeMs = Math.floor(rand() * 100_000);

			const alreadyShownIds = new Set<string>();
			const returnedByToolIds = new Set<string>();
			const replacedIds = new Set<string>();
			const candidates: RestoredCompletionCandidate[] = [];

			for (let i = 0; i < count; i++) {
				const seq = (i + 1) * 3 + Math.floor(rand() * 2);
				const id = `c-${trial}-${i}`;
				const rOwner = rand();
				const launchedBy = rOwner < 0.2 ? `child-${i % 3}` : undefined;
				const recipientSessionId = rOwner < 0.4 ? undefined : rOwner < 0.55 ? "s-other" : ownSessionId;
				// Mix expired, fresh, future (clock rollback), and missing timestamps arbitrarily.
				const rTs = rand();
				const entryTimestampMs =
					rTs < 0.2
						? undefined
						: rTs < 0.45
							? nowMs - maxAgeMs - Math.floor(rand() * 500_000) - 1
							: rTs < 0.75
								? nowMs - Math.floor(rand() * (maxAgeMs + 1))
								: nowMs + Math.floor(rand() * 500_000) + 1;

				if (rand() < 0.12) alreadyShownIds.add(id);
				if (rand() < 0.12) returnedByToolIds.add(id);
				if (rand() < 0.12) replacedIds.add(id);

				candidates.push(makeCandidate(seq, id, { launchedBy, recipientSessionId, entryTimestampMs }));
			}

			// Shuffle input order to ensure selection depends strictly on seq, never array order.
			for (let i = candidates.length - 1; i > 0; i--) {
				const j = Math.floor(rand() * (i + 1));
				[candidates[i], candidates[j]] = [candidates[j]!, candidates[i]!];
			}

			const res = selectRestoredCompletions({
				ownSessionId,
				isForkedSession,
				candidates,
				alreadyShownIds,
				returnedByToolIds,
				replacedIds,
				maxDetailed,
				maxAgeMs,
				nowMs,
			});

			// 1. Exact disjoint partition covering every candidate.
			const allIds = [
				...res.detailed.map((c) => c.completionId),
				...res.omitted.map((c) => c.completionId),
				...res.silentAckIds,
				...res.ignoredForeignIds,
			];
			assert.equal(allIds.length, count);
			assert.equal(new Set(allIds).size, count);

			// 2. Count bound.
			assert.ok(res.detailed.length <= maxDetailed);

			// 3. No foreign, child-launched, or already-received item in shown buckets.
			for (const item of [...res.detailed, ...res.omitted]) {
				assert.equal(item.envelope.launchedBy, undefined);
				assert.equal(isOwnRestorableEnvelope(item.envelope, ownSessionId, isForkedSession), true);
				assert.equal(alreadyShownIds.has(item.completionId), false);
				assert.equal(returnedByToolIds.has(item.completionId), false);
				assert.equal(replacedIds.has(item.completionId), false);
			}

			// 4. Strictly ascending seq within detailed and within omitted.
			for (let i = 1; i < res.detailed.length; i++) {
				assert.ok(res.detailed[i - 1]!.seq < res.detailed[i]!.seq);
			}
			for (let i = 1; i < res.omitted.length; i++) {
				assert.ok(res.omitted[i - 1]!.seq < res.omitted[i]!.seq);
			}

			// 5. omittedThroughSeq covers all omitted and strictly precedes every detailed item.
			if (res.omitted.length === 0) {
				assert.equal(res.omittedThroughSeq, undefined);
			} else {
				const maxOmitted = Math.max(...res.omitted.map((c) => c.seq));
				assert.equal(res.omittedThroughSeq, maxOmitted);
				for (const d of res.detailed) {
					assert.ok(res.omittedThroughSeq! < d.seq);
				}
			}
		}
	});
});
