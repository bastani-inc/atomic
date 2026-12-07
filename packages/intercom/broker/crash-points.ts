import { readFileSync } from "node:fs";
/**
 * Points where a test can make the broker crash, to prove what it has written by then survives (#4829). The broker
 * crashes at the point named by {@link BROKER_CRASH_AT_ENV}; with the variable unset, as outside tests, nothing happens.
 */
export const BROKER_CRASH_AT_ENV = "ATOMIC_INTERCOM_BROKER_CRASH_AT";

/** A departing session's asks are off their live routes, and not yet kept for its return. */
export const DEPARTURE_ASKS_TAKEN = "departure-asks-taken";

/** A departing session's asks to it are off their live routes, and not yet kept for its return. */
export const DEPARTURE_ASKS_TO_IT_TAKEN = "departure-asks-to-it-taken";

/** #4996: a departing session that ended has failed the asks to it for their connected askers, before that is saved. */
export const DEPARTURE_ASKS_TO_IT_FAILED = "departure-asks-to-it-failed";

/**
 * #5145: a broker failing the asks to a recipient that ended has queued an away asker's failure in the outbox, before it
 * cleared the ask or woke the asker's broker.
 */
export const ASK_FAILURE_QUEUED = "ask-failure-queued";

/** #5999 durable wake queue: a message for a subagent that ended is kept, and its sender not yet answered `queued`. */
export const ENDED_QUEUE_KEPT = "ended-queue-kept";

/**
 * #5999 durable wake queue: a kept message reached its subagent, which confirmed saving it (the delivered-message
 * authority accepted it), and its row is not yet deleted.
 */
export const ENDED_QUEUE_RECEIVED = "ended-queue-received";

/**
 * #5999 durable wake queue: a kept message was just handed to its subagent, which has not confirmed it (it may have it).
 */
export const ENDED_QUEUE_HANDED_OVER = "ended-queue-handed-over";

/**
 * A test can make the commit of the delivery records holding this message's record fail once, as a full disk would,
 * while the broker lives on: the variable names the message id, or, as `file:<path>`, a file the test writes the id
 * to once it knows it. With the variable unset, as outside tests, nothing happens.
 */
export const BROKER_COMMIT_FAILS_FOR_ENV = "ATOMIC_INTERCOM_BROKER_COMMIT_FAILS_FOR";

const commitFaultsTaken = new Set<string>();

function commitFaultTarget(): string | undefined {
	const value = process.env[BROKER_COMMIT_FAILS_FOR_ENV];
	if (value === undefined || !value.startsWith("file:")) return value;
	try {
		return readFileSync(value.slice("file:".length)).toString("utf8").trim();
	} catch {
		return undefined;
	}
}

/** Whether the commit that will hold `messageId`'s record fails: true once per message, when a test asked for it. */
export function takeCommitFault(messageId: string): boolean {
	if (process.env[BROKER_COMMIT_FAILS_FOR_ENV] === undefined || commitFaultsTaken.has(messageId)) return false;
	if (commitFaultTarget() !== messageId) return false;
	commitFaultsTaken.add(messageId);
	return true;
}

/** Crash here, as a kill would, when a test asked for `point`. */
export function crashPoint(point: string): void {
	if (process.env[BROKER_CRASH_AT_ENV] === point) process.kill(process.pid, "SIGKILL");
}

/**
 * A test can make the broker's opening of the files it keeps for sessions (asks for away sessions, delivery records) take
 * this many milliseconds, as a disk busy with other work makes it. With the variable unset, as outside tests, it takes
 * what the disk takes.
 */
export const BROKER_STORE_OPEN_DELAY_ENV = "ATOMIC_INTERCOM_BROKER_STORE_OPEN_DELAY_MS";

/** The opening delay a test asked for, in milliseconds; 0 outside tests. */
export function storeOpenDelayMs(): number {
	const value = Number(process.env[BROKER_STORE_OPEN_DELAY_ENV]);
	return Number.isFinite(value) && value > 0 ? value : 0;
}

/** A test can lower how long the broker waits for those files to be made ready, from its default. */
export const BROKER_STORE_PREPARATION_WAIT_ENV = "ATOMIC_INTERCOM_BROKER_STORE_PREPARATION_WAIT_MS";

/** How long the broker waits for its files to be made ready: `fallback`, or a test's shorter wait. */
export function storePreparationWaitMs(fallback: number): number {
	const value = Number(process.env[BROKER_STORE_PREPARATION_WAIT_ENV]);
	return Number.isFinite(value) && value > 0 && value < fallback ? value : fallback;
}

/** A test can lower how many bytes of frames the broker holds while it opens those files, from its default. */
export const BROKER_HELD_INPUT_MAX_BYTES_ENV = "ATOMIC_INTERCOM_BROKER_HELD_INPUT_MAX_BYTES";

/** The bound on held frames' bytes: `fallback`, or a test's lower one. */
export function heldInputMaxBytes(fallback: number): number {
	const value = Number(process.env[BROKER_HELD_INPUT_MAX_BYTES_ENV]);
	return Number.isFinite(value) && value > 0 && value < fallback ? value : fallback;
}

/**
 * A test can make each sync of the delivery records' log take this many milliseconds, as a disk busy with other work
 * makes it. With the variable unset, as outside tests, it takes what the disk takes.
 */
export const BROKER_RECORD_SYNC_DELAY_ENV = "ATOMIC_INTERCOM_BROKER_RECORD_SYNC_DELAY_MS";

/** The sync delay a test asked for, in milliseconds; 0 outside tests. */
export function recordSyncDelayMs(): number {
	const value = Number(process.env[BROKER_RECORD_SYNC_DELAY_ENV]);
	return Number.isFinite(value) && value > 0 ? value : 0;
}

/** A test can make every sync of the delivery records' log fail, as a failing disk would (`1`). */
export const BROKER_RECORD_SYNC_FAILS_ENV = "ATOMIC_INTERCOM_BROKER_RECORD_SYNC_FAILS";

/** Whether a test asked for the syncs to fail. */
export function recordSyncFails(): boolean {
	return process.env[BROKER_RECORD_SYNC_FAILS_ENV] === "1";
}
