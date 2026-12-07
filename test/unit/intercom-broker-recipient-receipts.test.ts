import assert from "node:assert/strict";
import type net from "node:net";
import { test, vi } from "vitest";
import { DeliveredMessageCache } from "../../packages/intercom/broker/delivered-message-cache.js";
import { PendingQuestionIndex } from "../../packages/intercom/broker/pending-question-index.js";
import { RecipientReceipts, UNCERTAIN_RECEIPT_REASON } from "../../packages/intercom/broker/recipient-receipts.js";
import {
	type BrokerConnectedSession,
	deliveryTargetIdentity,
	handleBrokerSend,
} from "../../packages/intercom/broker/send-handler.js";
import { buildMessageSendSignature } from "../../packages/intercom/broker/send-signature.js";
import { SupervisorChannelCache } from "../../packages/intercom/broker/supervisor-channel.js";
import { RECIPIENT_RECEIPT_TIMEOUT_MS, RECIPIENT_SAVE_MAX_WAIT_MS } from "../../packages/intercom/retry-policy.js";
import type { BrokerMessage, Message } from "../../packages/intercom/types.js";
import { sleep } from "../helpers/runtime.js";

const SHORT_RECEIPT_WAIT_MS = 20;

function connected(id: string, acknowledgesReceipt: boolean, returnAddress?: string): BrokerConnectedSession {
	return {
		socket: {} as net.Socket,
		info: { id, name: id, cwd: "/tmp", model: "test", pid: 1, startedAt: 1, lastActivity: 1 },
		...(returnAddress === undefined ? {} : { registrationReturnAddress: returnAddress }),
		...(acknowledgesReceipt ? { acknowledgesReceipt: true as const } : {}),
	};
}

function fixture(options: { acknowledgesReceipt?: boolean; senderTimeoutMs?: number } = {}) {
	const sender = connected("sender", false);
	const recipient = connected("recipient", options.acknowledgesReceipt ?? true, "recipient-home");
	const sessions = new Map([
		[sender.info.id, sender],
		[recipient.info.id, recipient],
	]);
	const cache = new DeliveredMessageCache();
	const questions = new PendingQuestionIndex();
	const receipts = new RecipientReceipts<BrokerConnectedSession>(options.senderTimeoutMs ?? 60_000);
	const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
	const send = (outgoing: Message, attemptId = "attempt-1") =>
		handleBrokerSend(
			sender.socket,
			{ type: "send", to: recipient.info.id, message: outgoing, attemptId },
			sender.info.id,
			sessions,
			cache,
			(socket, message) => {
				writes.push({ socket, message });
				return true;
			},
			new SupervisorChannelCache(),
			questions,
			undefined,
			undefined,
			receipts,
		);
	const toSender = () => writes.filter((write) => write.socket === sender.socket).map((write) => write.message);
	const toRecipient = (socket = recipient.socket) =>
		writes.filter((write) => write.socket === socket).map((write) => write.message);
	const lookup = (outgoing: Message) =>
		cache.lookupForTarget(
			outgoing.id,
			buildMessageSendSignature(recipient.info.id, outgoing, sender.info.id),
			deliveryTargetIdentity(recipient),
		);
	return { sender, recipient, sessions, cache, questions, receipts, send, toSender, toRecipient, lookup };
}

function message(id: string, expectsReply = false): Message {
	return { id, timestamp: 1, ...(expectsReply ? { expectsReply } : {}), content: { text: `body ${id}` } };
}

test("broker reports delivered only after the recipient confirms it saved the message (#3761)", () => {
	const { recipient, receipts, send, toSender, toRecipient, lookup } = fixture();
	const outgoing = message("saved-first");
	send(outgoing);
	assert.deepEqual(
		toRecipient().map((frame) => frame.type),
		["message"],
	);
	assert.deepEqual(toSender(), [], "a socket write alone is not delivery");
	assert.equal(lookup(outgoing), "uncertain", "the message stays reserved until the recipient confirms");

	assert.equal(receipts.settle(outgoing.id, deliveryTargetIdentity(recipient), recipient), true);
	assert.deepEqual(toSender(), [{ type: "delivered", messageId: outgoing.id, attemptId: "attempt-1" }]);
	assert.equal(lookup(outgoing), "match");
});

test("broker records an ask's pending question only when the recipient confirms it saved the ask (#3761)", () => {
	const { sender, recipient, questions, receipts, send, toSender } = fixture();
	const ask = message("ask-1", true);
	send(ask);
	assert.equal(questions.matchesReply(recipient.info.id, sender.info.id, ask.id), false);
	assert.deepEqual(toSender(), []);

	receipts.settle(ask.id, deliveryTargetIdentity(recipient), recipient);
	assert.equal(questions.matchesReply(recipient.info.id, sender.info.id, ask.id), true);
	assert.deepEqual(
		toSender().map((frame) => frame.type),
		["delivered"],
	);
});

test("broker sends an unconfirmed message again when the same recipient identity registers again (#3761)", () => {
	const { recipient, sessions, receipts, send, toSender } = fixture();
	const outgoing = message("before-crash");
	send(outgoing);
	sessions.delete(recipient.info.id);
	const restarted = connected("recipient-restarted", true, "recipient-home");
	sessions.set(restarted.info.id, restarted);
	const stranger = connected("stranger", true, "another-home");

	assert.deepEqual(receipts.framesFor(deliveryTargetIdentity(stranger)), []);
	assert.equal(receipts.settle(outgoing.id, deliveryTargetIdentity(stranger), stranger), false);
	const frames = receipts.framesFor(deliveryTargetIdentity(restarted));
	assert.deepEqual(
		frames.map((frame) => (frame.type === "message" ? frame.message.id : frame.type)),
		[outgoing.id],
	);
	assert.deepEqual(toSender(), []);

	assert.equal(receipts.settle(outgoing.id, deliveryTargetIdentity(restarted), restarted), true);
	assert.deepEqual(
		toSender().map((frame) => frame.type),
		["delivered"],
	);
});

test("broker tells the sender the outcome is uncertain when no confirmation arrives, and a same-id retry is sent again (#3761)", async () => {
	const { recipient, receipts, send, toSender, toRecipient, lookup } = fixture({
		senderTimeoutMs: SHORT_RECEIPT_WAIT_MS,
	});
	const outgoing = message("slow-save");
	send(outgoing);
	await sleep(SHORT_RECEIPT_WAIT_MS * 5);
	assert.deepEqual(toSender(), [
		{
			type: "delivery_failed",
			messageId: outgoing.id,
			attemptId: "attempt-1",
			reason: UNCERTAIN_RECEIPT_REASON,
			outcomeUnknown: true,
		},
	]);
	assert.equal(lookup(outgoing), "uncertain", "a timed-out message is not forgotten");

	send(outgoing, "attempt-2");
	assert.deepEqual(
		toRecipient().map((frame) => (frame.type === "message" ? frame.message.id : frame.type)),
		[outgoing.id, outgoing.id],
		"the retry reuses the message id, which the recipient deduplicates",
	);
	receipts.settle(outgoing.id, deliveryTargetIdentity(recipient), recipient);
	assert.deepEqual(toSender().at(-1), { type: "delivered", messageId: outgoing.id, attemptId: "attempt-2" });
	assert.equal(lookup(outgoing), "match");
});

test("broker keeps socket-write delivery for a recipient that does not confirm saves (#3761)", () => {
	const { receipts, send, toSender, lookup, recipient } = fixture({ acknowledgesReceipt: false });
	const outgoing = message("legacy");
	send(outgoing);
	assert.deepEqual(toSender(), [{ type: "delivered", messageId: outgoing.id, attemptId: "attempt-1" }]);
	assert.equal(lookup(outgoing), "match");
	assert.deepEqual(receipts.framesFor(deliveryTargetIdentity(recipient)), []);
});

test("a recipient still saving a message keeps its sender waiting past the receipt wait, and the sender hears it (#3983)", () => {
	vi.useFakeTimers();
	try {
		const { recipient, receipts, send, toSender } = fixture({ senderTimeoutMs: RECIPIENT_RECEIPT_TIMEOUT_MS });
		const outgoing = message("slow-commit");
		send(outgoing);
		// The recipient's save is held behind a busy journal; it reports progress before each wait would end.
		for (let report = 0; report < 4; report++) {
			vi.advanceTimersByTime(RECIPIENT_RECEIPT_TIMEOUT_MS - 1);
			assert.equal(receipts.extend(outgoing.id, deliveryTargetIdentity(recipient)), true);
		}
		assert.deepEqual(
			toSender(),
			Array.from({ length: 4 }, () => ({
				type: "send_held",
				messageId: outgoing.id,
				attemptId: "attempt-1",
				timeoutMs: RECIPIENT_RECEIPT_TIMEOUT_MS,
			})),
			"each progress report tells the sender to keep waiting, and nothing reports the outcome uncertain",
		);
		receipts.settle(outgoing.id, deliveryTargetIdentity(recipient), recipient);
		assert.deepEqual(toSender().at(-1), { type: "delivered", messageId: outgoing.id, attemptId: "attempt-1" });
	} finally {
		vi.useRealTimers();
	}
});

test("a recipient that stops reporting progress, or another recipient's report, does not keep the sender waiting (#3983)", () => {
	vi.useFakeTimers();
	try {
		const { recipient, receipts, send, toSender } = fixture({ senderTimeoutMs: RECIPIENT_RECEIPT_TIMEOUT_MS });
		const outgoing = message("dead-recipient");
		send(outgoing);
		const stranger = connected("stranger", true, "another-home");
		vi.advanceTimersByTime(RECIPIENT_RECEIPT_TIMEOUT_MS - 1);
		assert.equal(receipts.extend(outgoing.id, deliveryTargetIdentity(stranger)), false);
		assert.equal(receipts.extend(outgoing.id, deliveryTargetIdentity(recipient)), true);
		// The recipient's process died: no more reports, so the sender's wait ends one receipt wait later.
		vi.advanceTimersByTime(RECIPIENT_RECEIPT_TIMEOUT_MS);
		assert.deepEqual(toSender().at(-1), {
			type: "delivery_failed",
			messageId: outgoing.id,
			attemptId: "attempt-1",
			reason: UNCERTAIN_RECEIPT_REASON,
			outcomeUnknown: true,
		});
		assert.equal(receipts.extend(outgoing.id, deliveryTargetIdentity(recipient)), false, "the sender is gone");
	} finally {
		vi.useRealTimers();
	}
});

test("progress reports never hold a sender past the save cap (#3983)", () => {
	vi.useFakeTimers();
	try {
		const { recipient, receipts, send, toSender } = fixture({ senderTimeoutMs: RECIPIENT_RECEIPT_TIMEOUT_MS });
		const outgoing = message("stuck-save");
		send(outgoing);
		let extended = 0;
		while (receipts.extend(outgoing.id, deliveryTargetIdentity(recipient))) {
			extended += 1;
			vi.advanceTimersByTime(RECIPIENT_RECEIPT_TIMEOUT_MS - 1);
		}
		assert.ok(extended > 1);
		vi.advanceTimersByTime(RECIPIENT_RECEIPT_TIMEOUT_MS);
		assert.equal(toSender().at(-1)?.type, "delivery_failed");
		const held = toSender().filter((frame) => frame.type === "send_held");
		assert.ok(
			held.length * (RECIPIENT_RECEIPT_TIMEOUT_MS - 1) <= RECIPIENT_SAVE_MAX_WAIT_MS + RECIPIENT_RECEIPT_TIMEOUT_MS,
		);
	} finally {
		vi.useRealTimers();
	}
});

test("a message forgotten unconfirmed after the retention runs its lapse once, and one without a lapse quietly (#5095)", async () => {
	const receipts = new RecipientReceipts<BrokerConnectedSession>(10_000, SHORT_RECEIPT_WAIT_MS);
	const lapsed: string[] = [];
	const sender = { socket: {} as net.Socket };
	const frame: BrokerMessage = { type: "delivered", messageId: "m" };
	const awaited = (messageId: string, lapse?: () => void) => ({
		messageId,
		targetIdentity: "recipient",
		frame,
		complete: () => {},
		expire: () => {},
		...(lapse === undefined ? {} : { lapse }),
	});
	receipts.await(
		awaited("with-lapse", () => lapsed.push("with-lapse")),
		sender,
	);
	receipts.await(awaited("without-lapse"), sender);
	receipts.await(
		awaited("confirmed", () => lapsed.push("confirmed")),
		sender,
	);
	assert.equal(receipts.settle("confirmed", "recipient", connected("recipient", true)), true);
	await sleep(SHORT_RECEIPT_WAIT_MS * 5);
	assert.deepEqual(lapsed, ["with-lapse"]);
	assert.deepEqual(receipts.framesFor("recipient"), []);
});

function retriedAcrossRegistrations() {
	// One recipient under the same name and return address: its quitting registration, then the one it came back as.
	const named = (id: string): BrokerConnectedSession => {
		const session = connected(id, true, "recipient-home");
		return { ...session, info: { ...session.info, name: "recipient" } };
	};
	const leaving: BrokerConnectedSession = { ...named("leaving-registration"), leaving: true };
	const live = named("live-registration");
	const sender = connected("sender", false);
	const sessions = new Map([
		[sender.info.id, sender],
		[leaving.info.id, leaving],
	]);
	const cache = new DeliveredMessageCache();
	const receipts = new RecipientReceipts<BrokerConnectedSession>(60_000);
	const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
	const written: Array<(ok: boolean) => void> = [];
	const outgoing = message("retried-across-registrations");
	const send = (attemptId: string) =>
		handleBrokerSend(
			sender.socket,
			{ type: "send", to: "recipient", message: outgoing, attemptId },
			sender.info.id,
			sessions,
			cache,
			(socket, frame) => {
				writes.push({ socket, message: frame });
				return true;
			},
			new SupervisorChannelCache(),
			new PendingQuestionIndex(),
			(socket, frame, done) => {
				writes.push({ socket, message: frame });
				written.push(done);
			},
			undefined,
			receipts,
		);
	const comeBack = () => {
		sessions.delete(leaving.info.id);
		sessions.set(live.info.id, live);
	};
	const toSender = () => writes.filter((write) => write.socket === sender.socket).map((write) => write.message);
	return { live, receipts, written, outgoing, send, comeBack, toSender };
}

for (const firstWrite of ["written", "not written"] as const) {
	test(`a write to a quitting recipient that ends (${firstWrite}) after a retry replaced its wait leaves the retry to be delivered`, () => {
		const { live, receipts, written, outgoing, send, comeBack, toSender } = retriedAcrossRegistrations();
		send("attempt-1");
		// The quitting registration's write hasn't ended when the recipient comes back and the sender retries.
		comeBack();
		send("attempt-2");
		assert.equal(written.length, 2, JSON.stringify(toSender()));
		written[0]?.(firstWrite === "written");
		written[1]?.(true);
		assert.deepEqual(toSender(), [], "the retry still waits for the recipient to confirm");

		assert.equal(receipts.settle(outgoing.id, deliveryTargetIdentity(live), live), true);
		assert.deepEqual(toSender(), [{ type: "delivered", messageId: outgoing.id, attemptId: "attempt-2" }]);
		// Its delivery stays recorded: another retry is answered from the record, not sent again.
		send("attempt-3");
		assert.equal(written.length, 2);
		assert.deepEqual(toSender().at(-1), { type: "delivered", messageId: outgoing.id, attemptId: "attempt-3" });
	});
}

test("a retry of a message an earlier attempt may have handed to a recipient that does not confirm saves is refused with its outcome unknown", () => {
	const { cache, send, toSender, toRecipient } = fixture({ acknowledgesReceipt: false });
	const outgoing = message("maybe-there");
	// An earlier broker handed it over and stopped before it could record that the recipient had it.
	cache.reserve(
		outgoing.id,
		buildMessageSendSignature("recipient", outgoing, "sender"),
		Date.now(),
		deliveryTargetIdentity(connected("recipient", false, "recipient-home")),
	);
	send(outgoing, "attempt-2");
	assert.deepEqual(toRecipient(), [], "it is not sent again");
	assert.equal(toSender().at(-1)?.type, "delivery_failed");
	assert.equal((toSender().at(-1) as { outcomeUnknown?: true }).outcomeUnknown, true);
});
