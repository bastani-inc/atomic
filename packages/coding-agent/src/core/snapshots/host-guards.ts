/**
 * Checks a host passes on restore, rollback and init so the run refuses before anything is mounted or written:
 * the chain head it expects (`headMustBe`), the generation the mount helper's signed record names
 * (`expectGeneration`), and the shape of that record.
 */

import { SnapshotError } from "./types.js";

function invalidOption(name: string, reason: string): SnapshotError {
	return new SnapshotError({ code: "invalid-setting", message: `${name} ${reason}.`, retryable: false });
}

/** Refuses an option that must be a whole number of 0 or more. */
export function assertGenerationOption(name: "headMustBe" | "expectGeneration", value: number | undefined): void {
	if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
		throw invalidOption(name, `must be a whole number of 0 or more, not ${String(value)}`);
	}
}

/**
 * Refuses unless the store head is the generation the caller expects (0 means no head). `observed` is the head
 * generation read from storage, or `undefined` when the chain has no head.
 */
export function assertHeadIsExpected(options: {
	readonly chain: string;
	readonly headMustBe: number | undefined;
	readonly observed: number | undefined;
	readonly headUpdatedAt?: string;
	readonly action: string;
}): void {
	const { chain, headMustBe, observed, action } = options;
	if (headMustBe === undefined || (observed ?? 0) === headMustBe) return;
	const found = observed === undefined ? "has no head" : `head is at generation ${observed}`;
	const wanted = headMustBe === 0 ? "no head" : `generation ${headMustBe}`;
	throw new SnapshotError({
		code: "chain-conflict",
		conflict: observed === undefined ? "head-missing" : "head-advanced",
		...(observed !== undefined ? { headGeneration: observed } : {}),
		expectedGeneration: headMustBe,
		...(options.headUpdatedAt !== undefined ? { headUpdatedAt: options.headUpdatedAt } : {}),
		message:
			`Chain "${chain}" ${found}, but this ${action} expected ${wanted} (--head-must-be ${headMustBe}); ` +
			`nothing was mounted or changed. Run \`atomic snapshots list --chain ${chain}\` to see the chain.`,
		retryable: false,
	});
}

/** Refuses when the generation about to be mounted isn't the one the mount helper's signed record names. */
export function assertExpectedGeneration(options: {
	readonly chain: string;
	readonly expectGeneration: number | undefined;
	readonly generation: number;
}): void {
	const { chain, expectGeneration, generation } = options;
	if (expectGeneration === undefined || expectGeneration === generation) return;
	throw new SnapshotError({
		code: "chain-conflict",
		conflict: "head-advanced",
		headGeneration: generation,
		expectedGeneration: expectGeneration,
		message:
			`The record passed with --expect names generation ${expectGeneration} of chain "${chain}", but this run ` +
			`would mount generation ${generation}; nothing was mounted or changed.`,
		retryable: false,
	});
}

/** With a mount helper, the expected record goes to the helper as JSON, so plain text refuses before connecting. */
export function assertMountHelperRecord(expect: unknown, mountHelper: string | undefined): void {
	if (mountHelper === undefined || mountHelper === "" || expect === undefined) return;
	if (typeof expect === "object" && expect !== null) return;
	throw new SnapshotError({
		code: "invalid-setting",
		message:
			"With a mount helper, --expect (or ATOMIC_SNAPSHOTS_EXPECT) must be the signed JSON record the host gave you, " +
			"not plain text; nothing was mounted.",
		retryable: false,
	});
}
