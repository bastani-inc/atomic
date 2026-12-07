import type { TaskCompletionEnvelope } from "./completion.js";

/** Maximum number of individual completion summaries included in a single resume message. */
export const RESTORED_COMPLETION_MAX_DETAILED = 10;

/** Maximum age (24 hours) for individual completion summaries on resume; older ones roll into the summary count. */
export const RESTORED_COMPLETION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Up to this many omitted completion IDs are listed explicitly on the summary card; larger backlogs use watermark + exclusions. */
export const RESTORED_SUMMARY_EXACT_OMITTED_LIMIT = 512;

/** One pending completion intent candidate from session history, tagged with its append sequence. */
export interface RestoredCompletionCandidate {
	readonly seq: number;
	readonly completionId: string;
	readonly envelope: TaskCompletionEnvelope;
	/** Optional entry timestamp (ms since epoch) used only for the age cutoff, never for ordering. */
	readonly entryTimestampMs?: number;
}

/** One earlier large-backlog summary card's covered sequence prefix minus intents excluded when that summary ran. */
export interface OmittedCompletionRange {
	readonly throughSeq: number;
	readonly excludedIds: ReadonlySet<string>;
}

export interface SelectRestoredCompletionsInput {
	readonly ownSessionId: string;
	/** True when this session was forked from a parent session (`header.parentSessionId !== undefined`). */
	readonly isForkedSession: boolean;
	readonly candidates: readonly RestoredCompletionCandidate[];
	/** Completion IDs whose notice card is already present in this session. */
	readonly alreadyShownIds: ReadonlySet<string>;
	/** Completion IDs whose settled result was already persisted in a toolResult message of this session. */
	readonly returnedByToolIds: ReadonlySet<string>;
	/** Interrupted-by-restart fallback IDs already superseded by the command's own completion intent. */
	readonly replacedIds: ReadonlySet<string>;
	/** Sequence ranges already covered by earlier large-backlog resume summaries, each with its own excluded IDs. */
	readonly omittedRanges?: readonly OmittedCompletionRange[];
	readonly maxDetailed?: number;
	readonly maxAgeMs?: number;
	readonly nowMs: number;
}

export interface RestoredCompletionSelection {
	/** Up to `maxDetailed` genuinely new own completions to detail in the single resume message, ascending `seq`. */
	readonly detailed: readonly RestoredCompletionCandidate[];
	/** Older or age-expired own completions beyond the bound, folded into one summary line + `/tasks`, ascending `seq`. */
	readonly omitted: readonly RestoredCompletionCandidate[];
	/** Maximum `seq` across `omitted` (or `undefined` when none), stored on the summary card for crash-before-ack idempotency. */
	readonly omittedThroughSeq: number | undefined;
	/** Own completions already seen by the model or superseded: acknowledge silently without displaying a card. */
	readonly silentAckIds: readonly string[];
	/** Foreign, child-launched, or fork-inherited unattributed intents: ignored without displaying or acknowledging. */
	readonly ignoredForeignIds: readonly string[];
}

function compareBySeq(a: RestoredCompletionCandidate, b: RestoredCompletionCandidate): number {
	if (a.seq !== b.seq) return a.seq - b.seq;
	return a.completionId < b.completionId ? -1 : a.completionId > b.completionId ? 1 : 0;
}

/**
 * Whether `envelope` belongs to `ownSessionId` for own-session resume delivery.
 * Child-launched shell intents (`launchedBy !== undefined`) belong to that child's session, never the parent.
 * In a forked session, intents lacking an explicit `recipientSessionId === ownSessionId` are inherited parent
 * history and non-actionable.
 */
export function isOwnRestorableEnvelope(
	envelope: Pick<TaskCompletionEnvelope, "launchedBy" | "recipientSessionId">,
	ownSessionId: string,
	isForkedSession: boolean,
): boolean {
	if (envelope.launchedBy !== undefined) return false;
	if (envelope.recipientSessionId !== undefined) return envelope.recipientSessionId === ownSessionId;
	return !isForkedSession;
}

/** Deterministic admission key for a batched restored-completion summary message. */
export function restoredBatchCompletionKey(ownSessionId: string, lastCoveredSeq: number): string {
	return `restored-completions:${ownSessionId}:${lastCoveredSeq}`;
}

/**
 * Pure, deterministic selection of restored task-completion intents for a session resume.
 * Ordering is strictly by append sequence (`seq`), never by timestamps. Clock rollback (`nowMs < entryTimestampMs`)
 * treats age as 0 so valid completions are never expired by a backward clock jump.
 */
export function selectRestoredCompletions(input: SelectRestoredCompletionsInput): RestoredCompletionSelection {
	const maxDetailed = Math.max(0, Math.floor(input.maxDetailed ?? RESTORED_COMPLETION_MAX_DETAILED));
	const maxAgeMs = input.maxAgeMs ?? RESTORED_COMPLETION_MAX_AGE_MS;

	// Deduplicate by completionId keeping the highest sequence number, then sort strictly by seq ascending.
	const byId = new Map<string, RestoredCompletionCandidate>();
	for (const candidate of input.candidates) {
		const existing = byId.get(candidate.completionId);
		if (existing === undefined || candidate.seq >= existing.seq) byId.set(candidate.completionId, candidate);
	}
	const ordered = [...byId.values()].sort(compareBySeq);

	const ignoredForeignIds: string[] = [];
	const silentAckIds: string[] = [];
	const eligible: RestoredCompletionCandidate[] = [];

	for (const candidate of ordered) {
		if (!isOwnRestorableEnvelope(candidate.envelope, input.ownSessionId, input.isForkedSession)) {
			ignoredForeignIds.push(candidate.completionId);
			continue;
		}
		if (
			input.alreadyShownIds.has(candidate.completionId) ||
			input.returnedByToolIds.has(candidate.completionId) ||
			input.replacedIds.has(candidate.completionId) ||
			(input.omittedRanges?.some(
				(range) => candidate.seq <= range.throughSeq && !range.excludedIds.has(candidate.completionId),
			) ??
				false)
		) {
			silentAckIds.push(candidate.completionId);
			continue;
		}
		eligible.push(candidate);
	}

	// Causal prefix expiry: once any item at seq_k is fresh, all later items (seq >= seq_k) happened
	// causally at or after a fresh event and stay fresh even if the wall clock jumped backwards between writes.
	// This guarantees every omitted item has strictly smaller seq than every detailed item.
	const isRawExpired = (candidate: RestoredCompletionCandidate): boolean => {
		const ts = candidate.entryTimestampMs;
		return (
			maxAgeMs >= 0 &&
			ts !== undefined &&
			Number.isFinite(ts) &&
			Number.isFinite(input.nowMs) &&
			input.nowMs >= ts &&
			input.nowMs - ts > maxAgeMs
		);
	};

	let firstFreshIndex = 0;
	while (firstFreshIndex < eligible.length && isRawExpired(eligible[firstFreshIndex]!)) {
		firstFreshIndex += 1;
	}
	const omitted: RestoredCompletionCandidate[] = eligible.slice(0, firstFreshIndex);
	const fresh: RestoredCompletionCandidate[] = eligible.slice(firstFreshIndex);

	let detailed: RestoredCompletionCandidate[];
	if (fresh.length > maxDetailed) {
		const overflow = fresh.length - maxDetailed;
		for (let i = 0; i < overflow; i++) omitted.push(fresh[i]!);
		detailed = fresh.slice(overflow);
	} else {
		detailed = fresh;
	}

	const omittedThroughSeq = omitted.length > 0 ? omitted[omitted.length - 1]!.seq : undefined;

	return {
		detailed,
		omitted,
		omittedThroughSeq,
		silentAckIds,
		ignoredForeignIds,
	};
}
