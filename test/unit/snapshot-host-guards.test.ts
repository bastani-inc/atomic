import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
	assertExpectedGeneration,
	assertExpectedSnapshotBase,
	assertGenerationOption,
	assertHeadIsExpected,
	assertMountHelperRecord,
} from "../../packages/coding-agent/src/core/snapshots/host-guards.js";
import { isSnapshotError } from "../../packages/coding-agent/src/core/snapshots/types.js";

/** The error `run` throws, as the fields a caller reads. */
function refusal(run: () => void): Record<string, unknown> {
	try {
		run();
	} catch (error) {
		assert.ok(isSnapshotError(error), String(error));
		const fields: Record<string, unknown> = { code: error.code, message: error.message, retryable: error.retryable };
		for (const key of ["conflict", "headGeneration", "expectedGeneration", "headUpdatedAt"] as const) {
			if (error[key] !== undefined) fields[key] = error[key];
		}
		return fields;
	}
	assert.fail("expected a refusal");
}

describe("a generation a host passes as an option", () => {
	test("may be any whole number of 0 or more, or absent", () => {
		for (const value of [undefined, 0, 1, Number.MAX_SAFE_INTEGER]) assertGenerationOption("headMustBe", value);
	});

	for (const value of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
		test(`is refused when it is ${value}`, () => {
			assert.deepEqual(
				refusal(() => assertGenerationOption("expectGeneration", value)),
				{
					code: "invalid-setting",
					message: `expectGeneration must be a whole number of 0 or more, not ${value}.`,
					retryable: false,
				},
			);
		});
	}
});

describe("the head a host expects", () => {
	test("passes when the head is the expected generation, or there is none and none was expected", () => {
		assertHeadIsExpected({ chain: "c", headMustBe: 3, observed: 3, action: "save" });
		assertHeadIsExpected({ chain: "c", headMustBe: 0, observed: undefined, action: "save" });
		assertHeadIsExpected({ chain: "c", headMustBe: undefined, observed: 7, action: "save" });
	});

	test("refuses a chain with no head when a generation was expected, naming what a restore leaves alone", () => {
		assert.deepEqual(
			refusal(() =>
				assertHeadIsExpected({ chain: "chain-a", headMustBe: 2, observed: undefined, action: "restore" }),
			),
			{
				code: "chain-conflict",
				conflict: "head-missing",
				expectedGeneration: 2,
				message:
					'Chain "chain-a" has no head, but this restore expected generation 2 (--head-must-be 2); nothing was mounted or changed. Run `atomic snapshots list --chain chain-a` to see the chain.',
				retryable: false,
			},
		);
	});

	test("refuses a head when none was expected, naming the head, when it moved, and that a save saved nothing", () => {
		assert.deepEqual(
			refusal(() =>
				assertHeadIsExpected({
					chain: "chain-a",
					headMustBe: 0,
					observed: 4,
					headUpdatedAt: "2026-12-07T02:00:00.000Z",
					action: "save",
				}),
			),
			{
				code: "chain-conflict",
				conflict: "head-advanced",
				headGeneration: 4,
				expectedGeneration: 0,
				headUpdatedAt: "2026-12-07T02:00:00.000Z",
				message:
					'Chain "chain-a" head is at generation 4, but this save expected no head (--head-must-be 0); nothing was saved. Run `atomic snapshots list --chain chain-a` to see the chain.',
				retryable: false,
			},
		);
	});
});

describe("the generation a mount helper's record names", () => {
	test("refuses another generation than the one the run would mount", () => {
		assertExpectedGeneration({ chain: "chain-a", expectGeneration: 5, generation: 5 });
		assertExpectedGeneration({ chain: "chain-a", expectGeneration: undefined, generation: 5 });
		assert.deepEqual(
			refusal(() => assertExpectedGeneration({ chain: "chain-a", expectGeneration: 5, generation: 6 })),
			{
				code: "chain-conflict",
				expectedGeneration: 5,
				message:
					'The record passed with --expect names generation 5 of chain "chain-a", but this run would mount generation 6; nothing was mounted or changed.',
				retryable: false,
			},
		);
	});
});

describe("the record passed to a mount helper", () => {
	const PLAIN_TEXT = {
		code: "invalid-setting",
		message:
			"With a mount helper, --expect (or ATOMIC_SNAPSHOTS_EXPECT) must be the signed JSON record the host gave you, not plain text; nothing was mounted.",
		retryable: false,
	};

	test("must be a JSON object, not plain text or null", () => {
		assertMountHelperRecord({ generation: 1 }, "/run/atomic/helper.sock");
		assert.deepEqual(
			refusal(() => assertMountHelperRecord("generation 1", "/run/atomic/helper.sock")),
			PLAIN_TEXT,
		);
		assert.deepEqual(
			refusal(() => assertMountHelperRecord(null, "/run/atomic/helper.sock")),
			PLAIN_TEXT,
		);
	});

	test("may be anything without a mount helper, an empty one included", () => {
		for (const helper of [undefined, ""]) assertMountHelperRecord("generation 1", helper);
		assertMountHelperRecord(undefined, "/run/atomic/helper.sock");
	});
});

describe("the base a host expects", () => {
	const base = { baseId: "base-1", rawSha256: "a".repeat(64), compactSha256: "b".repeat(64) };

	test("passes the same base, with or without its compact digest named", () => {
		assertExpectedSnapshotBase(base, base, "The record");
		assertExpectedSnapshotBase(base, { baseId: "base-1", rawSha256: "a".repeat(64) }, "The record");
	});

	for (const [what, expected, mismatch] of [
		["another base ID", { ...base, baseId: "base-2" }, 'base "base-1", not "base-2"'],
		[
			"another raw digest",
			{ ...base, rawSha256: "c".repeat(64) },
			`raw SHA-256 ${"a".repeat(64)}, not ${"c".repeat(64)}`,
		],
		[
			"another compact digest",
			{ ...base, compactSha256: "d".repeat(64) },
			`compact SHA-256 ${"b".repeat(64)}, not ${"d".repeat(64)}`,
		],
	] as const) {
		test(`refuses ${what}, naming the first field that differs`, () => {
			assert.deepEqual(
				refusal(() => assertExpectedSnapshotBase(base, expected, "The base record")),
				{
					code: "wrong-base",
					message: `The base record names ${mismatch}, so Atomic won't use it. Check which base the host recorded for this document.`,
					retryable: false,
				},
			);
		});
	}
});
