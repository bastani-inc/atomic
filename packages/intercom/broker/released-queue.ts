import {
	ENDED_CHILD_OWNER_AWAY_MAX_MS,
	ENDED_CHILD_QUEUE_BYTES_MAX,
	ENDED_CHILD_QUEUE_BYTES_TOTAL_MAX,
} from "./ended-child-wakes.js";
import { EndedChildQueueDeadlineError, EndedChildQueueFullError, EndedChildQueuePreWriteError } from "./ended-child-wakes.js";
import { normalizeReservationTarget } from "./released-children.js";

/** Durable wake queue: whether a send answered `queued` for a released child was kept, refused before any write, or neither. */
export type ReleasedKeepOutcome =
	| { readonly kind: "kept" }
	| { readonly kind: "refused"; readonly reason: string }
	| { readonly kind: "unknown" };

const MEBIBYTE = 1024 * 1024;

const mebibytes = (bytes: number): string => `${Math.ceil(bytes / MEBIBYTE)} MiB`;

/**
 * Why a message the sender's broker queued for a released child another broker's owner reserved is not delivered: the
 * reservation it waited on ended without that child registering under that owner (the owner gave the child up, or
 * another session or owner took its place), as also after that broker restarted.
 */
export function notHeldAgainReason(childName: string): string {
	return `Subagent ${JSON.stringify(childName)} this message was queued for no longer waits for it: the session that launched it gave it up, or another session took its place. The message was not delivered.`;
}

/**
 * Why a message queued for a released child is not delivered: its owner's broker has not renewed the child's
 * reservation for as long as an owner may be away.
 */
export function ownerAwayReason(childName: string): string {
	return `Subagent ${JSON.stringify(childName)} did not come back for this message: the session that launched it has not been back for ${Math.round(ENDED_CHILD_OWNER_AWAY_MAX_MS / 86_400_000)} days. The message was not delivered; send it again if it is still needed.`;
}

/** Why a message for a released child cannot be kept, in the words of its refusal. */
export function notKeptReason(target: string, why: string): string {
	return `Intercom could not keep this message for ${target} until it is woken (${why}); it was not queued. Send it again.`;
}

/**
 * Why a message of `bytes` does not fit where messages for subagents are kept, given what the store keeps for its child
 * and in all; undefined when it fits. The same bounds as for a subagent that ended.
 */
export function releasedQueueFull(bytes: number, stored: { readonly child: number; readonly total: number }): string | undefined {
	if (bytes > ENDED_CHILD_QUEUE_BYTES_MAX)
		return `it takes ${mebibytes(bytes)} where it is kept, more than the ${mebibytes(ENDED_CHILD_QUEUE_BYTES_MAX)} that can wait for one subagent`;
	if (stored.child + bytes > ENDED_CHILD_QUEUE_BYTES_MAX) return `${mebibytes(stored.child)} of messages already wait for it`;
	if (stored.total + bytes > ENDED_CHILD_QUEUE_BYTES_TOTAL_MAX)
		return `Intercom already keeps ${mebibytes(stored.total)} of messages for subagents`;
	return undefined;
}

/**
 * What a failed write of a released child's message means for its sender. Only an error that proves nothing was written
 * refuses it; any other may have left the row behind, so its outcome is unknown.
 */
export function releasedKeepFailure(error: unknown, target: string): ReleasedKeepOutcome {
	if (error instanceof EndedChildQueueFullError && error.reason !== undefined) return { kind: "refused", reason: error.reason };
	if (
		error instanceof EndedChildQueueDeadlineError ||
		error instanceof EndedChildQueueFullError ||
		error instanceof EndedChildQueuePreWriteError
	)
		return { kind: "refused", reason: notKeptReason(target, error.message) };
	return { kind: "unknown" };
}

/**
 * Whether a message sent to `target` was sent to the child that registered: to its name, its Intercom id or its own
 * session, never to another name or id its owner kept for it.
 */
export function addressesRegisteredChild(
	target: string,
	child: { readonly name: string; readonly id: string; readonly returnAddress?: string },
): boolean {
	const normalized = normalizeReservationTarget(target);
	return [child.name, child.id, child.returnAddress].some(
		(name) => name !== undefined && normalizeReservationTarget(name) === normalized,
	);
}

/** Why a message queued for a released child did not reach it: the child came back under another name or id. */
export function notAddressedReason(childName: string, target: string): string {
	return `Subagent ${JSON.stringify(childName)} came back without the name or id ${JSON.stringify(target)} this message was sent to. The message was not delivered.`;
}
