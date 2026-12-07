import assert from "node:assert/strict";
import type net from "node:net";
import { test, vi } from "vitest";
import { BROKER_COMMIT_FAILS_FOR_ENV } from "../../packages/intercom/broker/crash-points.js";
import {
	DELIVERED_MESSAGE_MAX_ENTRIES,
	DeliveredMessageCache,
} from "../../packages/intercom/broker/delivered-message-cache.js";
import { PendingQuestionIndex } from "../../packages/intercom/broker/pending-question-index.js";
import { RecipientReceipts } from "../../packages/intercom/broker/recipient-receipts.js";
import { releasedReservationKey } from "../../packages/intercom/broker/released-children.js";
import { RestoringRecipients } from "../../packages/intercom/broker/restoring-recipients.js";
import {
	type BrokerConnectedSession,
	type ConfirmedMessageWriter,
	deliveryTargetIdentity,
	handleBrokerSend,
	type RestoringRecipientHold,
} from "../../packages/intercom/broker/send-handler.js";
import { buildMessageSendSignature } from "../../packages/intercom/broker/send-signature.js";
import { SupervisorChannelCache } from "../../packages/intercom/broker/supervisor-channel.js";
import type { BrokerMessage, ClientMessage, Message, SessionInfo } from "../../packages/intercom/types.js";

function session(
	id: string,
	name: string,
	socket: net.Socket,
	registrationReturnAddress?: string,
): BrokerConnectedSession {
	const info: SessionInfo = {
		id,
		name,
		cwd: "/tmp",
		model: "test",
		pid: 1,
		startedAt: 1,
		lastActivity: 1,
	};
	return {
		socket,
		info,
		...(registrationReturnAddress === undefined ? {} : { registrationReturnAddress }),
	};
}

function message(id: string, text = "hello"): Message {
	return { id, timestamp: 1, content: { text } };
}

test("non-agent recipients cannot create deliveries or pending questions through any send route", () => {
	const senderSocket = {} as net.Socket;
	const controlSocket = {} as net.Socket;
	const sender = session("sender", "sender", senderSocket);
	const control = session("control-id", "Control", controlSocket);
	control.info = { ...control.info, recipientPurpose: "control" };
	sender.supervisorId = control.info.id;
	const sessions = new Map([
		[sender.info.id, sender],
		[control.info.id, control],
	]);
	const cache = new DeliveredMessageCache();
	const pending = new PendingQuestionIndex();
	const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
	for (const type of ["send", "supervisor_send"]) {
		for (const to of [control.info.id, "CONTROL"]) {
			for (const expectsReply of [false, true]) {
				const id = `${type}-${to}-${expectsReply}`;
				const outgoing = { ...message(id), expectsReply };
				handleBrokerSend(
					senderSocket,
					{ type, to, message: outgoing },
					sender.info.id,
					sessions,
					cache,
					(socket, message) => {
						writes.push({ socket, message });
						return true;
					},
					new SupervisorChannelCache(),
					pending,
				);
				assert.equal(cache.lookup(id, buildMessageSendSignature(to, outgoing, sender.info.id)), "miss");
				assert.equal(writes.at(-1)?.message.type, "delivery_failed");
			}
		}
	}
	assert.equal(
		writes.some((entry) => entry.socket === controlSocket),
		false,
	);
	assert.deepEqual(pending.takeForTarget(control.info.id), []);

	// A hidden control's display name must not make a real same-name agent ambiguous.
	const agent = session("agent-id", "Control", {} as net.Socket);
	agent.info.status = "tool:bash";
	sessions.set(agent.info.id, agent);
	handleBrokerSend(
		senderSocket,
		{ type: "send", to: "control", message: message("real-agent") },
		sender.info.id,
		sessions,
		cache,
		(socket, message) => {
			writes.push({ socket, message });
			return true;
		},
	);
	assert.equal(writes.at(-1)?.message.type, "delivered");
	assert.equal(writes.at(-2)?.socket, agent.socket);
});

test("hidden controls preserve duplicate-agent ambiguity and its exact disambiguation guidance", () => {
	for (const name of ["CONTROL", ""]) {
		const sender = session("sender", "sender", {} as net.Socket);
		const agents = [session("first", name, {} as net.Socket), session("second", name, {} as net.Socket)];
		const control = session("control", name.toLowerCase(), {} as net.Socket);
		control.info = { ...control.info, recipientPurpose: "control" };
		const sessions = new Map([sender, ...agents, control].map((peer) => [peer.info.id, peer]));
		const writes: BrokerMessage[] = [];
		handleBrokerSend(
			sender.socket,
			{ type: "send", to: name, message: message(`ambiguous-${name}`) },
			sender.info.id,
			sessions,
			new DeliveredMessageCache(),
			(_socket, frame) => {
				writes.push(frame);
				return true;
			},
		);
		assert.deepEqual(writes, [
			{
				type: "delivery_failed",
				messageId: `ambiguous-${name}`,
				attemptId: undefined,
				reason: `Multiple sessions named "${name}" are connected. Use the session ID instead.`,
			},
		]);
	}
});

test("broker wire send dedupes a reconnect and rejects target, payload, or distinct-sender conflicts", () => {
	const senderOne = {} as net.Socket;
	const reconnectedSender = {} as net.Socket;
	const senderTwo = {} as net.Socket;
	const recipient = {} as net.Socket;
	const other = {} as net.Socket;
	const sessions = new Map<string, BrokerConnectedSession>([
		["sender-1", session("sender-1", "sender", senderOne, "sender-return-1")],
		["recipient", session("recipient", "recipient", recipient)],
		["other", session("other", "other", other)],
	]);
	const cache = new DeliveredMessageCache();
	const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
	const write = (socket: net.Socket, value: BrokerMessage) => {
		writes.push({ socket, message: value });
		return true;
	};

	handleBrokerSend(
		senderOne,
		{ type: "send", to: "recipient", message: message("stable"), attemptId: "attempt-1" },
		"sender-1",
		sessions,
		cache,
		write,
	);
	handleBrokerSend(
		senderOne,
		{ type: "send", to: "recipient", message: message("stable"), attemptId: "attempt-2" },
		"sender-1",
		sessions,
		cache,
		write,
	);
	assert.equal(writes.filter((entry) => entry.socket === recipient && entry.message.type === "message").length, 1);
	assert.deepEqual(
		writes.flatMap((entry) =>
			entry.socket === senderOne && entry.message.type === "delivered" ? [entry.message.attemptId] : [],
		),
		["attempt-1", "attempt-2"],
	);

	handleBrokerSend(
		senderOne,
		{ type: "send", to: "recipient", message: message("stable", "changed"), attemptId: "attempt-3" },
		"sender-1",
		sessions,
		cache,
		write,
	);
	handleBrokerSend(
		senderOne,
		{ type: "send", to: "other", message: message("stable"), attemptId: "attempt-4" },
		"sender-1",
		sessions,
		cache,
		write,
	);
	const conflicts = writes.filter((entry) => entry.socket === senderOne && entry.message.type === "delivery_failed");
	assert.equal(conflicts.length, 2);
	assert.deepEqual(
		conflicts.flatMap((entry) => (entry.message.type === "delivery_failed" ? [entry.message.attemptId] : [])),
		["attempt-3", "attempt-4"],
	);
	assert.equal(writes.filter((entry) => entry.socket === recipient && entry.message.type === "message").length, 1);
	assert.equal(writes.filter((entry) => entry.socket === other && entry.message.type === "message").length, 0);

	sessions.delete("sender-1");
	sessions.set("sender-reconnected", session("sender-reconnected", "sender", reconnectedSender, "sender-return-1"));
	handleBrokerSend(
		reconnectedSender,
		{ type: "send", to: "recipient", message: message("stable"), attemptId: "attempt-5" },
		"sender-reconnected",
		sessions,
		cache,
		write,
	);
	assert.equal(
		writes.filter(
			(entry) =>
				entry.socket === reconnectedSender &&
				entry.message.type === "delivered" &&
				entry.message.attemptId === "attempt-5",
		).length,
		1,
	);
	assert.equal(
		writes.filter((entry) => entry.socket === recipient && entry.message.type === "message").length,
		1,
		"a reconnected sender receives the retained acknowledgment without duplicate delivery",
	);

	sessions.delete("sender-reconnected");
	sessions.set("sender-2", session("sender-2", "sender", senderTwo, "sender-return-2"));
	handleBrokerSend(
		senderTwo,
		{ type: "send", to: "recipient", message: message("stable"), attemptId: "attempt-6" },
		"sender-2",
		sessions,
		cache,
		write,
	);
	const senderConflict = writes.find(
		(entry) =>
			entry.socket === senderTwo &&
			entry.message.type === "delivery_failed" &&
			entry.message.attemptId === "attempt-6",
	)?.message;
	assert.equal(senderConflict?.type, "delivery_failed");
	if (senderConflict?.type === "delivery_failed") assert.equal(senderConflict.reasonCode, "message_id_conflict");
	assert.equal(
		writes.filter((entry) => entry.socket === recipient && entry.message.type === "message").length,
		1,
		"a different return identity cannot claim another sender's delivered message ID",
	);
});

test("a deduplicated question rebinds only its accepted target and sender group identity", () => {
	const originalSocket = {} as net.Socket;
	const reconnectedSocket = {} as net.Socket;
	const targetSocket = {} as net.Socket;
	const logicalTarget = "reviewer";
	const senderGroup = "reviewers";
	const targetGroup = senderGroup;
	const original = {
		...session("sender-old", "sender", originalSocket, "stable-sender"),
		registrationGroup: "default",
	};
	original.info.group = "default";
	original.info.groups = ["default", senderGroup];
	const target = { ...session("target", "reviewer", targetSocket), registrationGroup: targetGroup };
	target.info.group = targetGroup;
	target.info.groups = [targetGroup, "default"];
	const sessions = new Map<string, BrokerConnectedSession>([
		[original.info.id, original],
		[target.info.id, target],
	]);
	const cache = new DeliveredMessageCache();
	const pending = new PendingQuestionIndex();
	const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
	const write = (socket: net.Socket, value: BrokerMessage) => {
		writes.push({ socket, message: value });
		return true;
	};
	const question = { ...message("stable-question", "choose"), expectsReply: true };
	const send = (socket: net.Socket, senderId: string, outgoing: Message = question) =>
		handleBrokerSend(
			socket,
			{ type: "send", to: logicalTarget, message: outgoing },
			senderId,
			sessions,
			cache,
			write,
			new SupervisorChannelCache(),
			pending,
		);

	send(originalSocket, original.info.id);
	assert.equal(pending.matchesReply(target.info.id, original.info.id, question.id), true);
	pending.pruneSender(original.info.id);
	sessions.delete(original.info.id);
	const reconnected = {
		...session("sender-new", "sender", reconnectedSocket, "stable-sender"),
		registrationGroup: "default",
	};
	reconnected.info.group = "default";
	reconnected.info.groups = ["default", senderGroup];
	sessions.set(reconnected.info.id, reconnected);

	send(reconnectedSocket, reconnected.info.id);
	assert.equal(pending.matchesReply(target.info.id, reconnected.info.id, question.id), true);
	assert.equal(
		writes.filter((entry) => entry.socket === targetSocket && entry.message.type === "message").length,
		1,
		"rebinding must not redeliver the accepted question",
	);

	pending.pruneSender(reconnected.info.id);
	reconnected.info.groups = ["default", "other-group"];
	send(reconnectedSocket, reconnected.info.id);
	assert.equal(
		pending.matchesReply(target.info.id, reconnected.info.id, question.id),
		false,
		"changed sender groups cannot claim the accepted reply route",
	);

	const changedPayload = { ...question, content: { text: "changed" } };
	send(reconnectedSocket, reconnected.info.id, changedPayload);
	const payloadConflict = writes.find(
		(entry) =>
			entry.socket === reconnectedSocket &&
			entry.message.type === "delivery_failed" &&
			entry.message.reasonCode === "message_id_conflict",
	)?.message;
	assert.equal(payloadConflict?.type, "delivery_failed");
});

test.each(["delivery lookup", "reservation"] as const)(
	"cached unanswered ask retry through %s delivers the first reply after sender reconnect (#3666)",
	(cachedPath) => {
		const asker = session("asker-old", "asker", {} as net.Socket, "stable-asker");
		let target = session("target", "target", {} as net.Socket, "stable-target");
		const originalTarget = target;
		const sessions = new Map([
			[asker.info.id, asker],
			[target.info.id, target],
		]);
		const cache = new DeliveredMessageCache();
		const pending = new PendingQuestionIndex();
		const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
		const send = (sender: BrokerConnectedSession, to: string, outgoing: Message, requirePendingReply = false) =>
			handleBrokerSend(
				sender.socket,
				{ type: "send", to, message: outgoing, ...(requirePendingReply ? { requirePendingReply: true } : {}) },
				sender.info.id,
				sessions,
				cache,
				(socket, value) => {
					writes.push({ socket, message: value });
					return true;
				},
				new SupervisorChannelCache(),
				pending,
			);
		const question = { ...message("reconnected-question"), expectsReply: true };
		send(asker, target.info.id, question);
		pending.pruneSender(asker.info.id);
		sessions.delete(asker.info.id);
		const reconnected = session("asker-new", "asker", {} as net.Socket, "stable-asker");
		sessions.set(reconnected.info.id, reconnected);
		sessions.delete(target.info.id);
		target = session("target-new", "target", {} as net.Socket, "stable-target");
		sessions.set(target.info.id, target);
		if (cachedPath === "reservation") vi.spyOn(cache, "lookupForTarget").mockReturnValueOnce("miss");
		send(reconnected, "target", question);
		assert.equal(writes.at(-1)?.message.type, "delivered");
		const reply = { ...message("reconnected-reply"), replyTo: question.id };
		send(target, reconnected.info.id, reply, true);
		assert.equal(writes.at(-1)?.message.type, "delivered");
		assert.deepEqual(
			writes.filter((entry) => entry.message.type === "message"),
			[
				{ socket: originalTarget.socket, message: { type: "message", from: asker.info, message: question } },
				{ socket: reconnected.socket, message: { type: "message", from: target.info, message: reply } },
			],
		);
		pending.pruneSender(reconnected.info.id);
		sessions.delete(reconnected.info.id);
		const afterAnswer = session("asker-after-answer", "asker", {} as net.Socket, "stable-asker");
		sessions.set(afterAnswer.info.id, afterAnswer);
		if (cachedPath === "reservation") vi.spyOn(cache, "lookupForTarget").mockReturnValueOnce("miss");
		send(afterAnswer, "target", question);
		assert.equal(writes.at(-1)?.message.type, "delivered");
		send(target, afterAnswer.info.id, { ...reply, id: "second-reconnected-reply" }, true);
		assert.equal(writes.at(-1)?.message.type, "delivery_failed");
	},
);

test("logical target stays stable across recipient transport churn and preserves raw-alias conflicts", () => {
	const senderSocket = {} as net.Socket;
	const originalRecipientSocket = {} as net.Socket;
	const replacementRecipientSocket = {} as net.Socket;
	const sender = session("sender", "sender", senderSocket, "stable-sender");
	const originalRecipient = session("recipient-old", "recipient", originalRecipientSocket, "stable-recipient");
	const sessions = new Map<string, BrokerConnectedSession>([
		[sender.info.id, sender],
		[originalRecipient.info.id, originalRecipient],
	]);
	const cache = new DeliveredMessageCache();
	const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
	const write = (socket: net.Socket, outgoing: BrokerMessage) => {
		writes.push({ socket, message: outgoing });
		return true;
	};
	const stable = message("recipient-churn", "same payload");
	handleBrokerSend(
		senderSocket,
		{ type: "send", to: originalRecipient.info.id, logicalTarget: "recipient", message: stable },
		sender.info.id,
		sessions,
		cache,
		write,
	);
	sessions.delete(originalRecipient.info.id);
	const replacementRecipient = session("recipient-new", "recipient", replacementRecipientSocket, "stable-recipient");
	sessions.set(replacementRecipient.info.id, replacementRecipient);
	handleBrokerSend(
		senderSocket,
		{ type: "send", to: replacementRecipient.info.id, logicalTarget: "recipient", message: stable },
		sender.info.id,
		sessions,
		cache,
		write,
	);
	assert.equal(
		writes.filter((entry) => entry.message.type === "message").length,
		1,
		"a freshly resolved transport ID must not alter the logical operation",
	);

	handleBrokerSend(
		senderSocket,
		{ type: "send", to: replacementRecipient.info.id, logicalTarget: replacementRecipient.info.id, message: stable },
		sender.info.id,
		sessions,
		cache,
		write,
	);
	assert.equal(
		writes.some(
			(entry) => entry.message.type === "delivery_failed" && entry.message.reasonCode === "message_id_conflict",
		),
		true,
		"a different caller-issued alias cannot claim the accepted raw-target identity",
	);

	const otherRecipient = session("recipient-other", "recipient", replacementRecipientSocket, "different-recipient");
	sessions.delete(replacementRecipient.info.id);
	sessions.set(otherRecipient.info.id, otherRecipient);
	handleBrokerSend(
		senderSocket,
		{ type: "send", to: otherRecipient.info.id, logicalTarget: "recipient", message: stable },
		sender.info.id,
		sessions,
		cache,
		write,
	);
	assert.equal(writes.filter((entry) => entry.message.type === "message").length, 1);
});

test("the former broker capacity boundary cannot redeliver an accepted operation", () => {
	const senderSocket = {} as net.Socket;
	const recipientSocket = {} as net.Socket;
	const sessions = new Map<string, BrokerConnectedSession>([
		["sender", session("sender", "sender", senderSocket, "stable-sender")],
		["recipient", session("recipient", "recipient", recipientSocket, "stable-recipient")],
	]);
	const cache = new DeliveredMessageCache();
	const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
	const write = (socket: net.Socket, outgoing: BrokerMessage) => {
		writes.push({ socket, message: outgoing });
		return true;
	};
	const accepted = message("retained-at-capacity", "deliver exactly once");
	handleBrokerSend(
		senderSocket,
		{ type: "send", to: "recipient", message: accepted },
		"sender",
		sessions,
		cache,
		write,
	);
	const now = Date.now();
	for (let index = 1; index < DELIVERED_MESSAGE_MAX_ENTRIES; index += 1) {
		assert.equal(cache.record(`unrelated-${index}`, `signature-${index}`, now), "recorded");
	}
	assert.equal(cache.record("over-capacity", "over-capacity-signature", now), "capacity");
	handleBrokerSend(
		senderSocket,
		{ type: "send", to: "recipient", message: accepted },
		"sender",
		sessions,
		cache,
		write,
	);
	assert.equal(
		writes.filter((entry) => entry.socket === recipientSocket && entry.message.type === "message").length,
		1,
	);
	assert.equal(
		writes.filter((entry) => entry.socket === senderSocket && entry.message.type === "delivered").length,
		2,
	);
});

test("an uncertain pre-forward reservation refuses retry without a recipient delivery", () => {
	const senderSocket = {} as net.Socket;
	const recipientSocket = {} as net.Socket;
	const sender = session("sender", "sender", senderSocket, "stable-sender");
	const recipient = session("recipient", "recipient", recipientSocket, "stable-recipient");
	const sessions = new Map<string, BrokerConnectedSession>([
		[sender.info.id, sender],
		[recipient.info.id, recipient],
	]);
	const cache = new DeliveredMessageCache();
	const uncertain = message("uncertain", "do not redeliver");
	const signature = buildMessageSendSignature("recipient", uncertain, "stable-sender");
	assert.equal(cache.reserve(uncertain.id, signature, Date.now(), deliveryTargetIdentity(recipient)), "recorded");
	const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
	handleBrokerSend(
		senderSocket,
		{ type: "send", to: "recipient", message: uncertain },
		sender.info.id,
		sessions,
		cache,
		(socket, outgoing) => {
			writes.push({ socket, message: outgoing });
			return true;
		},
	);
	assert.equal(
		writes.some((entry) => entry.socket === recipientSocket && entry.message.type === "message"),
		false,
	);
	assert.equal(
		writes.some(
			(entry) =>
				entry.socket === senderSocket &&
				entry.message.type === "delivery_failed" &&
				/cannot prove/.test(entry.message.reason),
		),
		true,
	);
});

test("public reply metadata requires the exact broker-recorded reverse question route", () => {
	const recipientSocket = {} as net.Socket;
	const askerSocket = {} as net.Socket;
	const imposterSocket = {} as net.Socket;
	const recipient = session("recipient", "recipient", recipientSocket);
	const asker = session("asker-new", "renamed-asker", askerSocket, "stable-asker");
	const imposter = session("imposter", "old-asker-name", imposterSocket, "different-peer");
	const sessions = new Map<string, BrokerConnectedSession>([
		[recipient.info.id, recipient],
		[asker.info.id, asker],
		[imposter.info.id, imposter],
	]);
	const pending = new PendingQuestionIndex();
	pending.record(asker.info.id, recipient.info.id, "question");
	const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
	handleBrokerSend(
		recipientSocket,
		{
			type: "send",
			to: "old-asker-name",
			requirePendingReply: true,
			message: { ...message("reply", "private answer"), replyTo: "question" },
		},
		recipient.info.id,
		sessions,
		new DeliveredMessageCache(),
		(socket, outgoing) => {
			writes.push({ socket, message: outgoing });
			return true;
		},
		undefined,
		pending,
	);
	assert.equal(
		writes.some((entry) => entry.socket === imposterSocket && entry.message.type === "message"),
		false,
	);
	assert.equal(
		writes.some(
			(entry) =>
				entry.socket === recipientSocket &&
				entry.message.type === "delivery_failed" &&
				/Pending question route/.test(entry.message.reason),
		),
		true,
	);
	assert.equal(pending.matchesReply(recipient.info.id, asker.info.id, "question"), true);
});

test("hidden same-name reply collisions refuse every letter case without disclosing the hidden id", () => {
	// Regression: #2603 — session names resolve case-insensitively; hidden collision refusal must match.
	for (const to of ["Parent", "parent", "PARENT"]) {
		const selfSocket = {} as net.Socket;
		const parentSocket = {} as net.Socket;
		const hiddenSocket = {} as net.Socket;
		const self = session("self", "self", selfSocket);
		const parent = session("2603abcd-1111-4111-8111-111111111111", "Parent", parentSocket);
		const hidden = session("hidden-private-id", "Parent", hiddenSocket);
		self.info.group = "child";
		parent.info.group = "parent";
		hidden.info.group = "private";
		const sessions = new Map<string, BrokerConnectedSession>([
			[self.info.id, self],
			[parent.info.id, parent],
			[hidden.info.id, hidden],
		]);
		const pending = new PendingQuestionIndex();
		pending.record(parent.info.id, self.info.id, "question");
		const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
		handleBrokerSend(
			selfSocket,
			{
				type: "send",
				to,
				expectedRecipientId: parent.info.id,
				requirePendingReply: true,
				message: { ...message("answer", "answer"), replyTo: "question" },
			},
			self.info.id,
			sessions,
			new DeliveredMessageCache(),
			(socket, outgoing) => {
				writes.push({ socket, message: outgoing });
				return true;
			},
			new SupervisorChannelCache(),
			pending,
		);
		assert.doesNotMatch(JSON.stringify(writes), /hidden-private-id/);
		assert.equal(writes.filter((entry) => entry.message.type === "message").length, 0, to);
		const ack = writes.at(-1)?.message;
		assert.equal(ack?.type, "delivery_failed", to);
		assert.equal(pending.matchesReply(self.info.id, parent.info.id, "question"), true, to);
	}
});

test("canonicalized prefix replies still refuse a hidden exact name or custom ID", () => {
	// Regression: #2603 — rewriting a unique prefix to the pending sender UUID
	// must not skip broker validation of the original selector.
	for (const hiddenIdentity of [
		{ id: "hidden-private-id", name: "2603abcd" },
		{ id: "2603abcd", name: "hidden-custom" },
	]) {
		const selfSocket = {} as net.Socket;
		const parentSocket = {} as net.Socket;
		const hiddenSocket = {} as net.Socket;
		const self = session("self", "self", selfSocket);
		const parent = session("2603abcd-1111-4111-8111-111111111111", "Parent", parentSocket);
		const hidden = session(hiddenIdentity.id, hiddenIdentity.name, hiddenSocket);
		self.info.group = "child";
		parent.info.group = "parent";
		hidden.info.group = "private";
		const sessions = new Map<string, BrokerConnectedSession>([
			[self.info.id, self],
			[parent.info.id, parent],
			[hidden.info.id, hidden],
		]);
		const pending = new PendingQuestionIndex();
		pending.record(parent.info.id, self.info.id, "question");
		const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
		handleBrokerSend(
			selfSocket,
			{
				type: "send",
				to: parent.info.id,
				logicalTarget: "2603abcd",
				expectedRecipientId: parent.info.id,
				requirePendingReply: true,
				message: { ...message("answer", "answer"), replyTo: "question" },
			},
			self.info.id,
			sessions,
			new DeliveredMessageCache(),
			(socket, outgoing) => {
				writes.push({ socket, message: outgoing });
				return true;
			},
			new SupervisorChannelCache(),
			pending,
		);
		assert.doesNotMatch(JSON.stringify(writes), /hidden-private-id/);
		assert.equal(writes.filter((entry) => entry.message.type === "message").length, 0, hiddenIdentity.id);
		const ack = writes.at(-1)?.message;
		assert.equal(ack?.type, "delivery_failed", hiddenIdentity.id);
		assert.equal(pending.matchesReply(self.info.id, parent.info.id, "question"), true, hiddenIdentity.id);
	}
});

test("canonicalized prefix replies refuse a later visible UUID, name, or custom ID collision", () => {
	// Regression: #2603 — rewriting a unique prefix to the pending sender UUID
	// must revalidate the original selector against current authorized sessions.
	for (const kind of ["unique", "uuid", "custom", "name"] as const) {
		const selfSocket = {} as net.Socket;
		const parentSocket = {} as net.Socket;
		const self = session("self", "self", selfSocket);
		const parent = session("2603abcd-1111-4111-8111-111111111111", "Parent", parentSocket);
		self.info.group = "child";
		parent.info.group = "parent";
		const sessions = new Map<string, BrokerConnectedSession>([
			[self.info.id, self],
			[parent.info.id, parent],
		]);
		if (kind !== "unique") {
			const collision =
				kind === "uuid"
					? session("2603abcd-2222-4222-8222-222222222222", "Other", {} as net.Socket)
					: kind === "custom"
						? session("2603abcd", "Other", {} as net.Socket)
						: session("other", "2603ABCD", {} as net.Socket);
			collision.info.group = "child";
			sessions.set(collision.info.id, collision);
		}
		const pending = new PendingQuestionIndex();
		pending.record(parent.info.id, self.info.id, "question");
		const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
		handleBrokerSend(
			selfSocket,
			{
				type: "send",
				to: parent.info.id,
				logicalTarget: "2603abcd",
				expectedRecipientId: parent.info.id,
				requirePendingReply: true,
				message: { ...message(`answer-${kind}`, "private answer"), replyTo: "question" },
			},
			self.info.id,
			sessions,
			new DeliveredMessageCache(),
			(socket, outgoing) => {
				writes.push({ socket, message: outgoing });
				return true;
			},
			new SupervisorChannelCache(),
			pending,
		);
		const deliveries = writes.filter((entry) => entry.message.type === "message").length;
		const ack = writes.at(-1)?.message;
		if (kind === "unique") {
			assert.equal(ack?.type, "delivered", kind);
			assert.equal(deliveries, 1, kind);
			assert.equal(pending.matchesReply(self.info.id, parent.info.id, "question"), false, kind);
		} else {
			assert.equal(ack?.type, "delivery_failed", kind);
			assert.equal(deliveries, 0, kind);
			assert.equal(pending.matchesReply(self.info.id, parent.info.id, "question"), true, kind);
		}
	}
});

test("unauthorized exact transport targets stay out of prefix ambiguity diagnostics", () => {
	// Regression: #2603 — a sender who still knows a formerly visible UUID can
	// submit that UUID as `to` and its prefix as logicalTarget. A visible
	// same-prefix peer must not make the refusal disclose the hidden name.
	const hiddenId = "2603abcd-2222-4222-8222-222222222222";
	for (const logicalTarget of [hiddenId, "2603abcd"] as const) {
		for (const replyTo of [undefined, "question"] as const) {
			const senderSocket = {} as net.Socket;
			const visibleSocket = {} as net.Socket;
			const hiddenSocket = {} as net.Socket;
			const sender = session("sender", "Sender", senderSocket);
			const visible = session("2603abcd-1111-4111-8111-111111111111", "Visible", visibleSocket);
			const hidden = session(hiddenId, "HIDDEN_PRIVATE_NAME", hiddenSocket);
			sender.info.group = "visible";
			visible.info.group = "visible";
			hidden.info.group = "private";
			const sessions = new Map([sender, visible, hidden].map((peer) => [peer.info.id, peer]));
			const pending = new PendingQuestionIndex();
			pending.record(visible.info.id, sender.info.id, "question");
			const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
			handleBrokerSend(
				senderSocket,
				{
					type: "send",
					to: hidden.info.id,
					logicalTarget,
					message: {
						...message(`probe-${logicalTarget}-${replyTo ?? "none"}`, "test"),
						...(replyTo === undefined ? {} : { replyTo }),
					},
				},
				sender.info.id,
				sessions,
				new DeliveredMessageCache(),
				(socket, outgoing) => {
					writes.push({ socket, message: outgoing });
					return true;
				},
				new SupervisorChannelCache(),
				pending,
			);
			assert.doesNotMatch(JSON.stringify(writes), /HIDDEN_PRIVATE_NAME/);
			assert.equal(writes.filter((entry) => entry.message.type === "message").length, 0, logicalTarget);
			assert.equal(writes.length, 1, logicalTarget);
			assert.equal(writes[0]?.socket, senderSocket, logicalTarget);
			const ack = writes[0]?.message;
			assert.equal(ack?.type, "delivery_failed", logicalTarget);
			assert.equal(pending.matchesReply(sender.info.id, visible.info.id, "question"), true, logicalTarget);
		}
	}
});

test("broker wire send keeps omitted retry fields compatible but rejects malformed present values", () => {
	const sender = {} as net.Socket;
	const recipient = {} as net.Socket;
	const sessions = new Map<string, BrokerConnectedSession>([
		["sender", session("sender", "sender", sender)],
		["recipient", session("recipient", "recipient", recipient)],
	]);
	const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
	const write = (socket: net.Socket, value: BrokerMessage) => {
		writes.push({ socket, message: value });
		return true;
	};
	const cache = new DeliveredMessageCache();

	handleBrokerSend(
		sender,
		{ type: "send", to: "recipient", message: message("legacy-ok") },
		"sender",
		sessions,
		cache,
		write,
	);
	const legacyAck = writes.find((entry) => entry.socket === sender && entry.message.type === "delivered")?.message;
	assert.equal(legacyAck?.type, "delivered");
	assert.equal(legacyAck?.attemptId, undefined);
	assert.equal(writes.filter((entry) => entry.socket === recipient && entry.message.type === "message").length, 1);

	handleBrokerSend(
		sender,
		{ type: "send", to: "missing", message: message("legacy-failed") },
		"sender",
		sessions,
		cache,
		write,
	);
	const legacyFailure = writes.find(
		(entry) => entry.message.type === "delivery_failed" && entry.message.messageId === "legacy-failed",
	)?.message;
	assert.equal(legacyFailure?.type, "delivery_failed");
	assert.equal(legacyFailure?.attemptId, undefined);

	handleBrokerSend(
		sender,
		{ type: "send", to: "recipient", message: message("bad-attempt"), attemptId: 42 },
		"sender",
		sessions,
		cache,
		write,
	);
	const malformed = writes.find(
		(entry) => entry.message.type === "delivery_failed" && entry.message.messageId === "bad-attempt",
	)?.message;
	assert.equal(malformed?.type, "delivery_failed");
	assert.match(malformed?.reason ?? "", /attemptId/);
	handleBrokerSend(
		sender,
		{ type: "send", to: "recipient", logicalTarget: 42, message: message("bad-logical-target") },
		"sender",
		sessions,
		cache,
		write,
	);
	const malformedLogicalTarget = writes.find(
		(entry) => entry.message.type === "delivery_failed" && entry.message.messageId === "bad-logical-target",
	)?.message;
	assert.equal(malformedLogicalTarget?.type, "delivery_failed");
	assert.match(malformedLogicalTarget?.reason ?? "", /logicalTarget/);
	handleBrokerSend(
		sender,
		{ type: "send", to: "recipient", requirePendingReply: false, message: message("bad-reply-route") },
		"sender",
		sessions,
		cache,
		write,
	);
	const malformedReplyRoute = writes.find(
		(entry) => entry.message.type === "delivery_failed" && entry.message.messageId === "bad-reply-route",
	)?.message;
	assert.equal(malformedReplyRoute?.type, "delivery_failed");
	assert.match(malformedReplyRoute?.reason ?? "", /requirePendingReply/);
	assert.equal(
		writes.filter((entry) => entry.socket === recipient && entry.message.type === "message").length,
		1,
		"malformed retry metadata must not downgrade and forward",
	);
});

test("broker rejects every malformed durable message field before routing", () => {
	const senderSocket = {} as net.Socket;
	const recipientSocket = {} as net.Socket;
	const sessions = new Map<string, BrokerConnectedSession>([
		["sender", session("sender", "sender", senderSocket)],
		["recipient", session("recipient", "recipient", recipientSocket)],
	]);
	const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
	const malformedMessages = [
		{ id: "bad-reply-error", timestamp: 1, replyError: { bad: true }, content: { text: "bad" } },
		{ id: "bad-source", timestamp: 1, source: {}, content: { text: "bad" } },
		{
			id: "bad-attachment",
			timestamp: 1,
			content: { text: "bad", attachments: [{ type: "file", name: "bad", content: "bad", language: 3 }] },
		},
	] as const;
	for (const malformed of malformedMessages) {
		handleBrokerSend(
			senderSocket,
			{ type: "send", to: "recipient", message: malformed },
			"sender",
			sessions,
			new DeliveredMessageCache(),
			(socket, value) => {
				writes.push({ socket, message: value });
				return true;
			},
		);
	}
	assert.equal(
		writes.some((entry) => entry.socket === recipientSocket),
		false,
	);
	assert.deepEqual(
		writes.map(({ message }) => message.type === "delivery_failed" && [message.messageId, message.reason]),
		malformedMessages.map((entry) => [entry.id, "Invalid message format"]),
	);
});

test("broker preserves all valid optional durable message fields verbatim", () => {
	const senderSocket = {} as net.Socket;
	const recipientSocket = {} as net.Socket;
	const sessions = new Map<string, BrokerConnectedSession>([
		["sender", session("sender", "sender", senderSocket)],
		["recipient", session("recipient", "recipient", recipientSocket)],
	]);
	const fullMessage: Message = {
		id: "full-message",
		timestamp: 123,
		replyTo: "question",
		expectsReply: false,
		replyError: "remote failure",
		source: { subagentRunId: "run", subagentAgent: "worker", subagentIndex: 2 },
		content: {
			text: "verbatim",
			attachments: [{ type: "snippet", name: "proof", content: "literal", language: "txt" }],
		},
	};
	const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
	handleBrokerSend(
		senderSocket,
		{ type: "send", to: "recipient", message: fullMessage },
		"sender",
		sessions,
		new DeliveredMessageCache(),
		(socket, value) => {
			writes.push({ socket, message: value });
			return true;
		},
	);
	const delivered = writes.find(({ socket, message }) => socket === recipientSocket && message.type === "message");
	assert.equal(delivered?.message.type, "message");
	if (delivered?.message.type === "message") assert.strictEqual(delivered.message.message, fullMessage);
});
test("broker routes the exact full session ID", () => {
	const sender = {} as net.Socket;
	const recipient = {} as net.Socket;
	const recipientId = "aa56071e-1111-4222-8333-123456789abc";
	const sessions = new Map<string, BrokerConnectedSession>([
		["sender", session("sender", "sender", sender)],
		[recipientId, session(recipientId, "recipient", recipient)],
	]);
	const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];

	handleBrokerSend(
		sender,
		{ type: "send", to: recipientId, message: message("full-id") },
		"sender",
		sessions,
		new DeliveredMessageCache(),
		(socket, value) => {
			writes.push({ socket, message: value });
			return true;
		},
	);

	assert.equal(
		writes.some((entry) => entry.socket === recipient && entry.message.type === "message"),
		true,
	);
	assert.equal(
		writes.some((entry) => entry.socket === sender && entry.message.type === "delivered"),
		true,
	);
});

test("broker routes a unique 8-character session UUID prefix", () => {
	const sender = {} as net.Socket;
	const recipient = {} as net.Socket;
	const recipientId = "aa56071e-1111-4222-8333-123456789abc";
	const sessions = new Map<string, BrokerConnectedSession>([
		["sender", session("sender", "sender", sender)],
		[recipientId, session(recipientId, "recipient", recipient)],
	]);
	const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];

	handleBrokerSend(
		sender,
		{ type: "send", to: recipientId.slice(0, 8), message: message("prefix") },
		"sender",
		sessions,
		new DeliveredMessageCache(),
		(socket, value) => {
			writes.push({ socket, message: value });
			return true;
		},
	);

	// Regression: #2603 — broker-side targeting uses the same fixed prefix contract.
	assert.equal(
		writes.some((entry) => entry.socket === recipient && entry.message.type === "message"),
		true,
	);
	assert.equal(
		writes.some((entry) => entry.socket === sender && entry.message.type === "delivered"),
		true,
	);
});

test("broker UUID prefix collisions remain isolated to the sender's intercom group", () => {
	// Regression: #2603 — an unreachable same-prefix session must not create ambiguity or expand routing scope.
	const senderSocket = {} as net.Socket;
	const reachableSocket = {} as net.Socket;
	const isolatedSocket = {} as net.Socket;
	const sender = session("sender", "sender", senderSocket);
	const reachable = session("2603abcd-1111-4222-8333-123456789abc", "reachable", reachableSocket);
	const isolated = session("2603abcd-9999-4222-8333-123456789abc", "isolated", isolatedSocket);
	sender.info.groups = ["alpha"];
	reachable.info.groups = ["alpha"];
	isolated.info.groups = ["beta"];
	const sessions = new Map<string, BrokerConnectedSession>([
		[sender.info.id, sender],
		[reachable.info.id, reachable],
		[isolated.info.id, isolated],
	]);
	const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];

	handleBrokerSend(
		senderSocket,
		{ type: "send", to: "2603abcd", message: message("group-prefix") },
		sender.info.id,
		sessions,
		new DeliveredMessageCache(),
		(socket, value) => {
			writes.push({ socket, message: value });
			return true;
		},
	);

	assert.equal(
		writes.some((entry) => entry.socket === reachableSocket && entry.message.type === "message"),
		true,
	);
	assert.equal(
		writes.some((entry) => entry.socket === isolatedSocket && entry.message.type === "message"),
		false,
	);
});

test("broker rejects an exact self session ID", () => {
	const sender = {} as net.Socket;
	const senderId = "aa56071e-1111-4222-8333-123456789abc";
	const sessions = new Map<string, BrokerConnectedSession>([[senderId, session(senderId, "sender", sender)]]);
	const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];

	handleBrokerSend(
		sender,
		{ type: "send", to: senderId, message: message("self-target") },
		senderId,
		sessions,
		new DeliveredMessageCache(),
		(socket, value) => {
			writes.push({ socket, message: value });
			return true;
		},
	);

	assert.equal(
		writes.some((entry) => entry.message.type === "message"),
		false,
	);
	const failure = writes.find((entry) => entry.message.type === "delivery_failed")?.message;
	assert.equal(failure?.type, "delivery_failed");
	assert.match(failure?.reason ?? "", /current session/i);
});

test("broker resolves an 8-character self UUID prefix before rejecting self-delivery", () => {
	const sender = {} as net.Socket;
	const senderId = "aa56071e-1111-4222-8333-123456789abc";
	const sessions = new Map<string, BrokerConnectedSession>([[senderId, session(senderId, "sender", sender)]]);
	const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];

	handleBrokerSend(
		sender,
		{ type: "send", to: senderId.slice(0, 8), message: message("self-prefix") },
		senderId,
		sessions,
		new DeliveredMessageCache(),
		(socket, value) => {
			writes.push({ socket, message: value });
			return true;
		},
	);

	assert.equal(
		writes.some((entry) => entry.message.type === "message"),
		false,
	);
	const failure = writes.find((entry) => entry.message.type === "delivery_failed")?.message;
	assert.equal(failure?.type, "delivery_failed");
	// Regression: #2603 — prefix resolution must not bypass the existing self-send guard.
	assert.match(failure?.reason ?? "", /current session/i);
});

test("broker records delivered questions and clears them only after routing the exact reply", () => {
	const asker = {} as net.Socket;
	const target = {} as net.Socket;
	const sessions = new Map<string, BrokerConnectedSession>([
		["asker-exact", session("asker-exact", "asker", asker)],
		["target-exact", session("target-exact", "target", target)],
	]);
	const pending = new PendingQuestionIndex();
	const cache = new DeliveredMessageCache();
	const write = () => true;

	handleBrokerSend(
		asker,
		{ type: "send", to: "target-exact", message: { ...message("question-exact"), expectsReply: true } },
		"asker-exact",
		sessions,
		cache,
		write,
		new SupervisorChannelCache(),
		pending,
	);
	assert.deepEqual(pending.takeForTarget("target-exact"), [
		{ senderSessionId: "asker-exact", targetSessionId: "target-exact", messageId: "question-exact" },
	]);

	pending.record("asker-exact", "target-exact", "question-exact");
	handleBrokerSend(
		target,
		{ type: "send", to: "asker-exact", message: { ...message("reply-exact"), replyTo: "question-exact" } },
		"target-exact",
		sessions,
		cache,
		write,
		new SupervisorChannelCache(),
		pending,
	);
	assert.deepEqual(pending.takeForTarget("target-exact"), []);
});

test.each(["delivery lookup", "reservation"] as const)(
	"cached ask retry through %s does not reopen an answered reply route (#3666)",
	(cachedPath) => {
		const asker = session("asker", "asker", {} as net.Socket);
		const target = session("target", "target", {} as net.Socket);
		const sessions = new Map([
			[asker.info.id, asker],
			[target.info.id, target],
		]);
		const cache = new DeliveredMessageCache();
		const pending = new PendingQuestionIndex();
		const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
		let targetWritable = false;
		const send = (sender: BrokerConnectedSession, to: string, outgoing: Message, requirePendingReply = false) =>
			handleBrokerSend(
				sender.socket,
				{ type: "send", to, message: outgoing, ...(requirePendingReply ? { requirePendingReply: true } : {}) },
				sender.info.id,
				sessions,
				cache,
				(socket, value) => {
					if (socket === target.socket && !targetWritable) return false;
					writes.push({ socket, message: value });
					return true;
				},
				new SupervisorChannelCache(),
				pending,
			);
		const question = { ...message("question"), expectsReply: true };
		send(asker, target.info.id, question);
		assert.equal(writes.at(-1)?.message.type, "delivery_failed");
		assert.equal(pending.matchesReply(target.info.id, asker.info.id, question.id), false);
		targetWritable = true;
		send(asker, target.info.id, question);
		assert.equal(pending.matchesReply(target.info.id, asker.info.id, question.id), true);
		send(asker, target.info.id, question);
		assert.equal(writes.at(-1)?.message.type, "delivered");
		assert.equal(pending.matchesReply(target.info.id, asker.info.id, question.id), true);
		send(target, asker.info.id, { ...message("reply-1"), replyTo: question.id }, true);
		assert.equal(writes.at(-1)?.message.type, "delivered");
		assert.equal(pending.matchesReply(target.info.id, asker.info.id, question.id), false);
		if (cachedPath === "reservation") vi.spyOn(cache, "lookupForTarget").mockReturnValueOnce("miss");
		send(asker, target.info.id, question);
		assert.equal(writes.at(-1)?.message.type, "delivered");
		assert.equal(pending.matchesReply(target.info.id, asker.info.id, question.id), false);
		send(target, asker.info.id, { ...message("reply-2"), replyTo: question.id }, true);
		const failure = writes.at(-1)?.message;
		assert.equal(failure?.type, "delivery_failed");
		if (failure?.type === "delivery_failed") assert.match(failure.reason, /Pending question route/);
		assert.deepEqual(
			writes.filter((entry) => entry.message.type === "message").map((entry) => entry.message),
			[
				{ type: "message", from: asker.info, message: question },
				{ type: "message", from: target.info, message: { ...message("reply-1"), replyTo: question.id } },
			],
		);
	},
);

test("explicit reply recipient binding is validated and retained in authority", () => {
	const sender = session("sender", "sender", {} as net.Socket);
	const recipient = session("recipient", "recipient", {} as net.Socket);
	const sessions = new Map([
		[sender.info.id, sender],
		[recipient.info.id, recipient],
	]);
	const cache = new DeliveredMessageCache();
	const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
	type SendFrame = Extract<ClientMessage, { type: "send" | "supervisor_send" }>;
	// Wire validation must also cover values excluded by the valid protocol type.
	type SendOverrides = Partial<Omit<SendFrame, "expectedRecipientId">> & {
		expectedRecipientId?: SendFrame["expectedRecipientId"] | null | false | 0;
	};
	const send = (frame: SendOverrides) => {
		handleBrokerSend(
			sender.socket,
			{
				type: "send",
				to: "recipient",
				message: { ...message("bound-reply"), replyTo: "ordinary-thread" },
				...frame,
			},
			sender.info.id,
			sessions,
			cache,
			(socket, message) => {
				writes.push({ socket, message });
				return true;
			},
			new SupervisorChannelCache(),
			new PendingQuestionIndex(),
		);
		return writes.at(-1)!.message;
	};
	for (const expectedRecipientId of [undefined, null, false, 0, "", " "] as const) {
		const result = send({ expectedRecipientId });
		assert.equal(result.type, "delivery_failed");
		if (result.type === "delivery_failed") assert.match(result.reason, /Invalid expectedRecipientId format/);
	}
	for (const frame of [
		{ expectedRecipientId: "other" },
		{ expectedRecipientId: recipient.info.id, message: message("not-a-reply") },
		{ expectedRecipientId: recipient.info.id, type: "supervisor_send" },
		{
			expectedRecipientId: recipient.info.id,
			message: { ...message("ask-not-reply"), replyTo: "thread", expectsReply: true },
		},
	] satisfies SendOverrides[])
		assert.equal(send(frame).type, "delivery_failed");
	assert.equal(writes.filter((entry) => entry.socket === recipient.socket).length, 0);
	assert.equal(send({ expectedRecipientId: recipient.info.id }).type, "delivered");
	assert.equal(send({ expectedRecipientId: recipient.info.id }).type, "delivered");
	const changed = send({});
	assert.equal(changed.type, "delivery_failed");
	if (changed.type === "delivery_failed") assert.equal(changed.reasonCode, "message_id_conflict");
	assert.equal(writes.filter((entry) => entry.socket === recipient.socket).length, 1);
	assert.equal(send({ message: { ...message("unbound-reply"), replyTo: "ordinary-thread" } }).type, "delivered");
});

test("a reply the broker could not write to its asker leaves the ask unanswered, so its recipient leaving still fails it (#5095)", () => {
	const asker = {} as net.Socket;
	const target = {} as net.Socket;
	const sessions = new Map<string, BrokerConnectedSession>([
		["asker-unwritten", session("asker-unwritten", "asker", asker)],
		["target-unwritten", session("target-unwritten", "target", target)],
	]);
	const pending = new PendingQuestionIndex();
	const writes: BrokerMessage[] = [];
	pending.record("asker-unwritten", "target-unwritten", "question-unwritten");
	handleBrokerSend(
		target,
		{
			type: "send",
			to: "asker-unwritten",
			requirePendingReply: true,
			message: { ...message("reply-unwritten"), replyTo: "question-unwritten" },
		},
		"target-unwritten",
		sessions,
		new DeliveredMessageCache(),
		(socket, frame) => {
			writes.push(frame);
			return socket !== asker;
		},
		new SupervisorChannelCache(),
		pending,
	);
	assert.equal(writes.at(-1)?.type, "delivery_failed");
	assert.deepEqual(pending.takeForTarget("target-unwritten"), [
		{ senderSessionId: "asker-unwritten", targetSessionId: "target-unwritten", messageId: "question-unwritten" },
	]);
});

/** Asker and recipient sessions with one ask from the asker recorded, as the broker routes it. */
function askedPair(label: string) {
	const asker: BrokerConnectedSession = {
		...session(`asker-${label}`, "asker", {} as net.Socket),
		acknowledgesReceipt: true,
	};
	const target = session(`target-${label}`, "target", {} as net.Socket);
	const sessions = new Map([asker, target].map((peer) => [peer.info.id, peer]));
	const pending = new PendingQuestionIndex();
	pending.record(asker.info.id, target.info.id, `question-${label}`);
	const reply = (writeConfirmed?: ConfirmedMessageWriter, receipts?: RecipientReceipts<BrokerConnectedSession>) =>
		handleBrokerSend(
			target.socket,
			{
				type: "send",
				to: asker.info.id,
				requirePendingReply: true,
				message: { ...message(`reply-${label}`), replyTo: `question-${label}` },
			},
			target.info.id,
			sessions,
			new DeliveredMessageCache(),
			() => true,
			new SupervisorChannelCache(),
			pending,
			writeConfirmed,
			undefined,
			receipts,
		);
	return { asker, target, pending, reply };
}

test("a reply whose asker never saves it before its receipt lapses leaves the ask unanswered (#5095)", async () => {
	const { asker, target, pending, reply } = askedPair("lapsed");
	reply(undefined, new RecipientReceipts<BrokerConnectedSession>(10_000, 20));
	await new Promise((resolveLapse) => setTimeout(resolveLapse, 100));
	assert.deepEqual(pending.takeForTarget(target.info.id, { ended: target.info }), [
		{ senderSessionId: asker.info.id, targetSessionId: target.info.id, messageId: "question-lapsed" },
	]);
});

test("a reply that fails to reach its asker after its recipient ended fails the ask then, once (#5095)", () => {
	const { target, pending, reply } = askedPair("write-fails");
	const lost: string[] = [];
	pending.onReplyLost((_question, held) => lost.push(held.message.id));
	let settle: ((written: boolean) => void) | undefined;
	reply((_socket, _frame, onSettled) => {
		settle = onSettled;
	});
	assert.deepEqual(pending.takeForTarget(target.info.id, { ended: target.info }), []);
	assert.deepEqual(lost, []);
	settle?.(false);
	assert.deepEqual(lost, ["ended:question-write-fails"]);
});

test("a reply that reaches the broker before the write of its ask is confirmed waits for that confirmation, then is delivered (#5252)", () => {
	const asker = session("asker-unconfirmed", "asker", {} as net.Socket);
	const target = session("target-unconfirmed", "target", {} as net.Socket);
	const sessions = new Map([asker, target].map((peer) => [peer.info.id, peer]));
	const pending = new PendingQuestionIndex();
	const cache = new DeliveredMessageCache();
	const writes: Array<{ socket: net.Socket; frame: BrokerMessage }> = [];
	const unconfirmed: Array<(written: boolean) => void> = [];
	// The broker's socket writes confirm on a later turn; a loaded host can read the recipient's reply first.
	const writeConfirmed: ConfirmedMessageWriter = (socket, frame, onSettled) => {
		writes.push({ socket, frame });
		unconfirmed.push(onSettled);
	};
	const send = (from: BrokerConnectedSession, to: string, outgoing: Message, requirePendingReply = false) =>
		handleBrokerSend(
			from.socket,
			{ type: "send", to, message: outgoing, ...(requirePendingReply ? { requirePendingReply: true } : {}) },
			from.info.id,
			sessions,
			cache,
			(socket, frame) => {
				writes.push({ socket, frame });
				return true;
			},
			new SupervisorChannelCache(),
			pending,
			writeConfirmed,
		);
	send(asker, target.info.id, { ...message("question-unconfirmed"), expectsReply: true });
	assert.equal(writes.at(-1)?.frame.type, "message", "the ask is written to its recipient");

	// The recipient answers the ask it received before the broker sees that write confirmed.
	send(target, asker.info.id, { ...message("reply-unconfirmed"), replyTo: "question-unconfirmed" }, true);
	assert.deepEqual(
		writes.filter(({ frame }) => frame.type === "delivery_failed"),
		[],
		"the reply is not refused while its ask's write is unconfirmed",
	);

	unconfirmed.shift()?.(true);
	assert.deepEqual(
		writes.filter(({ socket, frame }) => socket === target.socket && frame.type === "delivery_failed"),
		[],
	);
	assert.ok(
		writes.some(({ socket, frame }) => socket === asker.socket && frame.type === "message"),
		"the reply reaches its asker",
	);
});

test("a send to a released child that is back waits behind the send its sender still has held for it, and others go straight to it (#4326)", () => {
	const recipients = new RestoringRecipients(() => {});
	const childName = "released-child";
	recipients.reserve(releasedReservationKey(childName), "owner", childName, "default", [], {
		dormant: true,
		wake: true,
		replaceAliases: true,
	});
	const senderSocket = {} as net.Socket;
	const otherSocket = {} as net.Socket;
	const childSocket = {} as net.Socket;
	const sender = session("sender", "sender", senderSocket);
	const other = session("other", "other", otherSocket);
	const first = message("first");
	const admitted = recipients.admit(
		childName,
		{ id: sender.info.id, info: sender.info },
		{
			socket: senderSocket,
			senderId: sender.info.id,
			messageId: first.id,
			clientMessage: { type: "send", to: childName, message: first },
		},
		true,
	);
	assert.equal(admitted.kind, "held");
	// The child is routable while its registration completes; the send held for it has not been handed on yet.
	const child = session("child", childName, childSocket);
	const sessions = new Map<string, BrokerConnectedSession>([
		[sender.info.id, sender],
		[other.info.id, other],
		[child.info.id, child],
	]);
	const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
	const write = (socket: net.Socket, outgoing: BrokerMessage) => {
		writes.push({ socket, message: outgoing });
		return true;
	};
	const hold: RestoringRecipientHold = ({ socket, from, clientMessage, target, messageId, behindHeldOnly }) => {
		const held = { socket, senderId: from.info.id, messageId, clientMessage };
		const holder = { id: from.info.id, info: from.info };
		const admission =
			behindHeldOnly === true
				? recipients.admitBehind(target, holder, held, true)
				: recipients.admit(target, holder, held, true);
		return admission !== undefined && admission.kind === "held";
	};
	const send = (from: BrokerConnectedSession, socket: net.Socket, outgoing: Message) =>
		handleBrokerSend(
			socket,
			{ type: "send", to: childName, message: outgoing, awaitRestoringRecipient: true },
			from.info.id,
			sessions,
			new DeliveredMessageCache(),
			write,
			new SupervisorChannelCache(),
			new PendingQuestionIndex(),
			undefined,
			hold,
		);
	send(sender, senderSocket, message("second"));
	send(other, otherSocket, message("from-another-sender"));
	const toChild = () =>
		writes.flatMap((entry) =>
			entry.socket === childSocket && entry.message.type === "message" ? [entry.message.message.id] : [],
		);
	assert.deepEqual(toChild(), ["from-another-sender"], "only the other sender's send reached the child");
	assert.deepEqual(
		recipients
			.consume(undefined, { childName, groups: new Set(["default"]), authorizedBy: "owner" })
			.map((held) => held.messageId),
		["first", "second"],
		"the sender's sends are handed on once, in the order they were sent",
	);
});

test("a send reaches a live recipient only once its delivery record is durable, and its sender hears delivered only once the record of its arrival is", async () => {
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "intercom-send-durable-"));
	const cache = new DeliveredMessageCache(undefined, undefined, join(dir, "delivered.sqlite"));
	try {
		const senderSocket = {} as net.Socket;
		const recipientSocket = {} as net.Socket;
		const sender = session("sender", "sender", senderSocket);
		const recipient = session("recipient", "recipient", recipientSocket);
		const sessions = new Map([
			[sender.info.id, sender],
			[recipient.info.id, recipient],
		]);
		const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
		const send = (id: string) =>
			handleBrokerSend(
				senderSocket,
				{ type: "send", to: "recipient", message: message(id) },
				sender.info.id,
				sessions,
				cache,
				(socket, outgoing) => {
					writes.push({ socket, message: outgoing });
					return true;
				},
				new SupervisorChannelCache(),
				new PendingQuestionIndex(),
			);
		const received = () =>
			writes.flatMap(({ socket, message: frame }) =>
				socket === recipientSocket && frame.type === "message" ? [frame.message.id] : [],
			);
		const answers = () =>
			writes.flatMap(({ socket, message: frame }) =>
				socket === senderSocket && "messageId" in frame ? [`${frame.type}:${frame.messageId}`] : [],
			);
		send("first");
		send("second");
		assert.deepEqual(received(), [], "nothing is forwarded before the reservations commit");
		await cache.durable();
		assert.deepEqual(received(), ["first", "second"], "both go out after their shared commit, in order");
		assert.deepEqual(answers(), [], "the sender waits for the record of their arrival");
		await cache.durable();
		assert.deepEqual(answers(), ["delivered:first", "delivered:second"]);
	} finally {
		cache.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a send whose delivery record could not be saved is not forwarded, and its sender may send it again", async () => {
	class UnsavedRecords extends DeliveredMessageCache {
		override durable(): Promise<void> {
			return Promise.reject(new Error("disk I/O error"));
		}
	}
	const senderSocket = {} as net.Socket;
	const recipientSocket = {} as net.Socket;
	const sender = session("sender", "sender", senderSocket);
	const recipient = session("recipient", "recipient", recipientSocket);
	const sessions = new Map([
		[sender.info.id, sender],
		[recipient.info.id, recipient],
	]);
	const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
	handleBrokerSend(
		senderSocket,
		{ type: "send", to: "recipient", message: message("unsaved") },
		sender.info.id,
		sessions,
		new UnsavedRecords(),
		(socket, outgoing) => {
			writes.push({ socket, message: outgoing });
			return true;
		},
		new SupervisorChannelCache(),
		new PendingQuestionIndex(),
	);
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(
		writes.filter(({ socket }) => socket === recipientSocket),
		[],
		"nothing reaches the recipient",
	);
	const answer = writes.find(({ socket }) => socket === senderSocket)?.message;
	assert.equal(answer?.type, "delivery_failed");
	assert.match(answer?.type === "delivery_failed" ? answer.reason : "", /was not sent; send it again/);
});

test("a retry of a send that reached its recipient hears delivered only once the record of its arrival is durable", async () => {
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "intercom-retry-durable-"));
	const cache = new DeliveredMessageCache(undefined, undefined, join(dir, "delivered.sqlite"));
	try {
		const senderSocket = {} as net.Socket;
		const recipientSocket = {} as net.Socket;
		const sender = session("sender", "sender", senderSocket);
		const recipient = session("recipient", "recipient", recipientSocket);
		const sessions = new Map([
			[sender.info.id, sender],
			[recipient.info.id, recipient],
		]);
		const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
		const send = () =>
			handleBrokerSend(
				senderSocket,
				{ type: "send", to: "recipient", message: message("retried") },
				sender.info.id,
				sessions,
				cache,
				(socket, outgoing) => {
					writes.push({ socket, message: outgoing });
					return true;
				},
				new SupervisorChannelCache(),
				new PendingQuestionIndex(),
			);
		const delivered = () =>
			writes.filter(({ socket, message: frame }) => socket === senderSocket && frame.type === "delivered").length;
		send();
		await cache.durable();
		assert.equal(
			writes.filter(({ socket }) => socket === recipientSocket).length,
			1,
			"the first attempt reached the recipient",
		);
		// The record that it arrived waits for its commit; a retry now finds it, but may not answer from it yet.
		send();
		assert.equal(delivered(), 0, "no attempt hears delivered before the record of its arrival is durable");
		await cache.durable();
		assert.equal(delivered(), 2);
		assert.equal(writes.filter(({ socket }) => socket === recipientSocket).length, 1, "the retry is not sent again");
	} finally {
		cache.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a retry whose earlier attempt's record could not be saved is told the outcome is uncertain, not to send it again", async () => {
	class UnsavedRecords extends DeliveredMessageCache {
		failing = false;
		override durable(): Promise<void> | undefined {
			return this.failing ? Promise.reject(new Error("disk I/O error")) : undefined;
		}
	}
	const cache = new UnsavedRecords();
	const senderSocket = {} as net.Socket;
	const recipientSocket = {} as net.Socket;
	const sender = session("sender", "sender", senderSocket);
	const recipient = session("recipient", "recipient", recipientSocket);
	const sessions = new Map([
		[sender.info.id, sender],
		[recipient.info.id, recipient],
	]);
	const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
	const send = () =>
		handleBrokerSend(
			senderSocket,
			{ type: "send", to: "recipient", message: message("earlier") },
			sender.info.id,
			sessions,
			cache,
			(socket, outgoing) => {
				writes.push({ socket, message: outgoing });
				return true;
			},
			new SupervisorChannelCache(),
			new PendingQuestionIndex(),
		);
	send();
	cache.failing = true;
	send();
	await new Promise((resolve) => setImmediate(resolve));
	const answers = writes.filter(({ socket }) => socket === senderSocket).map(({ message: frame }) => frame);
	assert.equal(answers[0]?.type, "delivered", "the first attempt was delivered");
	assert.equal(answers[1]?.type, "delivery_failed");
	assert.match(
		answers[1]?.type === "delivery_failed" ? answers[1].reason : "",
		/may or may not have arrived; check with the recipient/,
	);
	assert.equal(
		answers[1]?.type === "delivery_failed" ? answers[1].outcomeUnknown : undefined,
		true,
		"the sender's tool reports the outcome as unknown, not as not delivered",
	);
	assert.equal(writes.filter(({ socket }) => socket === recipientSocket).length, 1);
});

test("a send resent on a new connection while its reservation for a recipient that doesn't confirm saves commits is answered once that commit ends, and a failed commit ends that connection too", async () => {
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "intercom-resent-reserved-"));
	const previous = process.env[BROKER_COMMIT_FAILS_FOR_ENV];
	process.env[BROKER_COMMIT_FAILS_FOR_ENV] = "resent";
	const cache = new DeliveredMessageCache(undefined, undefined, join(dir, "delivered.sqlite"));
	try {
		// The sender's first connection dropped after the broker read its send; its client sends it again on a new one.
		const droppedSocket = {} as net.Socket;
		const senderSocket = {} as net.Socket;
		const recipientSocket = {} as net.Socket;
		const sender = session("sender", "sender", senderSocket);
		const recipient = session("recipient", "recipient", recipientSocket);
		const sessions = new Map([
			[sender.info.id, sender],
			[recipient.info.id, recipient],
		]);
		const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
		const ended: net.Socket[] = [];
		const sendOn = (socket: net.Socket) =>
			handleBrokerSend(
				socket,
				{ type: "send", to: "recipient", message: message("resent") },
				sender.info.id,
				sessions,
				cache,
				(target, outgoing) => {
					writes.push({ socket: target, message: outgoing });
					return true;
				},
				new SupervisorChannelCache(),
				new PendingQuestionIndex(),
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				(socket) => ended.push(socket),
			);
		const answers = () => writes.flatMap(({ socket, message: frame }) => (socket === senderSocket ? [frame] : []));
		sendOn(droppedSocket);
		sendOn(senderSocket);
		assert.deepEqual(
			answers(),
			[],
			"the resent copy waits for the commit of the reservation it found: a send behind it on that connection is not handled first",
		);
		await cache.durable()?.catch(() => {});
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual(
			answers().map((frame) => [frame.type, frame.type === "delivery_failed" ? frame.outcomeUnknown : undefined]),
			[["delivery_failed", true]],
			"once the commit failed, the resent copy is told the outcome is unknown",
		);
		assert.ok(
			ended.includes(senderSocket),
			"and its connection ends, so what the sender sent behind it goes again after it, in order, on a new one",
		);
		assert.deepEqual(
			writes.filter(({ socket }) => socket === recipientSocket),
			[],
			"nothing reached the recipient",
		);
	} finally {
		cache.close();
		if (previous === undefined) delete process.env[BROKER_COMMIT_FAILS_FOR_ENV];
		else process.env[BROKER_COMMIT_FAILS_FOR_ENV] = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a send whose recipient leaves the sender's group while its delivery record commits is refused, not forwarded, and can be sent again", async () => {
	const { mkdtempSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const { setSessionGroups } = await import("../../packages/intercom/broker/group-membership.js");
	const dir = mkdtempSync(join(tmpdir(), "intercom-send-reach-"));
	const cache = new DeliveredMessageCache(undefined, undefined, join(dir, "delivered.sqlite"));
	try {
		const senderSocket = {} as net.Socket;
		const recipientSocket = {} as net.Socket;
		const sender = session("sender", "sender", senderSocket);
		const recipient = session("recipient", "recipient", recipientSocket);
		const sessions = new Map([
			[sender.info.id, sender],
			[recipient.info.id, recipient],
		]);
		const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
		const send = () =>
			handleBrokerSend(
				senderSocket,
				{ type: "send", to: "recipient", message: message("moved") },
				sender.info.id,
				sessions,
				cache,
				(socket, outgoing) => {
					writes.push({ socket, message: outgoing });
					return true;
				},
				new SupervisorChannelCache(),
				new PendingQuestionIndex(),
			);
		const received = () =>
			writes.flatMap(({ socket, message: frame }) =>
				socket === recipientSocket && frame.type === "message" ? [frame.message.id] : [],
			);
		const answers = () =>
			writes.flatMap(({ socket, message: frame }) =>
				socket === senderSocket && "messageId" in frame ? [frame] : [],
			);

		send();
		// The recipient leaves the group the send was checked against while its record is being saved.
		setSessionGroups(recipient.info, new Set(["elsewhere"]));
		await cache.durable();
		assert.deepEqual(received(), [], "nothing reaches a recipient the sender no longer reaches");
		const refused = answers()[0];
		assert.equal(refused?.type, "delivery_failed");
		assert.match(refused?.type === "delivery_failed" ? refused.reason : "", /different intercom group/);

		// Nothing went out, so the same message can be sent again once the recipient is back in reach.
		setSessionGroups(recipient.info, new Set(["default"]));
		send();
		await cache.durable();
		assert.deepEqual(received(), ["moved"]);
		await cache.durable();
		assert.deepEqual(
			answers().map((frame) => frame.type),
			["delivery_failed", "delivered"],
		);
	} finally {
		cache.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

for (const change of ["registration", "reach"] as const)
	test(`a retry that may have reached its recipient already is told the outcome is unknown when the recipient's ${change === "registration" ? "registration is replaced" : "groups leave the sender's reach"} while its record commits`, async () => {
		const { mkdtempSync, rmSync } = await import("node:fs");
		const { tmpdir } = await import("node:os");
		const { join } = await import("node:path");
		const { setSessionGroups } = await import("../../packages/intercom/broker/group-membership.js");
		const dir = mkdtempSync(join(tmpdir(), "intercom-send-uncertain-"));
		const cache = new DeliveredMessageCache(undefined, undefined, join(dir, "delivered.sqlite"));
		try {
			const senderSocket = {} as net.Socket;
			const recipientSocket = {} as net.Socket;
			const sender = session("sender", "sender", senderSocket, "stable-sender");
			const recipient: BrokerConnectedSession = {
				...session("recipient", "recipient", recipientSocket, "stable-recipient"),
				acknowledgesReceipt: true,
			};
			const sessions = new Map<string, BrokerConnectedSession>([
				[sender.info.id, sender],
				[recipient.info.id, recipient],
			]);
			const retried = message("retried", "maybe delivered already");
			const signature = buildMessageSendSignature("recipient", retried, "stable-sender");
			// The earlier attempt's record: it may have been forwarded, and its recipient never confirmed it.
			assert.equal(cache.reserve(retried.id, signature, Date.now(), deliveryTargetIdentity(recipient)), "recorded");
			await cache.durable();
			const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
			handleBrokerSend(
				senderSocket,
				{ type: "send", to: "recipient", message: retried },
				sender.info.id,
				sessions,
				cache,
				(socket, outgoing) => {
					writes.push({ socket, message: outgoing });
					return true;
				},
				new SupervisorChannelCache(),
				new PendingQuestionIndex(),
				undefined,
				undefined,
				new RecipientReceipts<BrokerConnectedSession>(10_000, 20),
			);
			if (change === "registration") sessions.set(recipient.info.id, { ...recipient, socket: {} as net.Socket });
			else setSessionGroups(recipient.info, new Set(["elsewhere"]));
			await cache.durable();
			assert.deepEqual(
				writes.filter(({ message: frame }) => frame.type === "message"),
				[],
				"the retry is not written to the recipient",
			);
			const answer = writes.find(({ socket }) => socket === senderSocket)?.message;
			assert.equal(answer?.type, "delivery_failed", JSON.stringify(answer));
			assert.equal(
				answer?.type === "delivery_failed" ? answer.outcomeUnknown : undefined,
				true,
				"the earlier attempt may have arrived, so the sender is not told to send it again",
			);
		} finally {
			cache.close();
			rmSync(dir, { recursive: true, force: true });
		}
	});

for (const retried of [false, true])
	for (const failure of ["write", "commit"] as const)
		test(`a reply ${retried ? "retried after an attempt that may have reached its asker keeps the ask answered and its outcome unknown" : "whose first attempt did not go out leaves the ask unanswered and can be sent again"} when its ${failure === "write" ? "write to the asker fails" : "record cannot be saved"}`, async () => {
			class Records extends DeliveredMessageCache {
				failing = false;
				override durable(): Promise<void> | undefined {
					return this.failing ? Promise.reject(new Error("disk I/O error")) : undefined;
				}
			}
			const cache = new Records();
			const askerSocket = {} as net.Socket;
			const replierSocket = {} as net.Socket;
			const asker: BrokerConnectedSession = {
				...session("asker-retried", "asker", askerSocket, "stable-asker"),
				acknowledgesReceipt: true,
			};
			const replier = session("replier-retried", "replier", replierSocket, "stable-replier");
			const sessions = new Map<string, BrokerConnectedSession>([
				[asker.info.id, asker],
				[replier.info.id, replier],
			]);
			const pending = new PendingQuestionIndex();
			pending.record(asker.info.id, replier.info.id, "question-retried");
			const reply = { ...message("reply-retried", "the answer"), replyTo: "question-retried" };
			const receipts = new RecipientReceipts<BrokerConnectedSession>(10_000, 20);
			const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
			let askerTakesWrites = true;
			const send = () =>
				handleBrokerSend(
					replierSocket,
					{ type: "send", to: asker.info.id, requirePendingReply: true, message: reply },
					replier.info.id,
					sessions,
					cache,
					(socket, outgoing) => {
						writes.push({ socket, message: outgoing });
						return socket !== askerSocket || askerTakesWrites;
					},
					new SupervisorChannelCache(),
					pending,
					undefined,
					undefined,
					receipts,
				);
			if (retried) {
				// The first attempt is written to the asker, which never confirms that it saved it.
				send();
				await new Promise((resolve) => setImmediate(resolve));
				assert.equal(writes.filter(({ socket }) => socket === askerSocket).length, 1);
				writes.length = 0;
			}
			askerTakesWrites = failure !== "write";
			cache.failing = failure === "commit";
			send();
			await new Promise((resolve) => setImmediate(resolve));
			const answer = writes.find(({ socket }) => socket === replierSocket)?.message;
			assert.equal(answer?.type, "delivery_failed", JSON.stringify(answer));
			assert.equal(
				answer?.type === "delivery_failed" ? answer.outcomeUnknown === true : undefined,
				retried,
				retried
					? `the earlier attempt may have reached the asker, so the replier is not told to send it again: ${JSON.stringify(answer)}`
					: `nothing went out, so the replier can send it again: ${JSON.stringify(answer)}`,
			);
			// The replier ends: an ask whose reply may be on its way waits for that reply, and an unanswered one fails now.
			assert.deepEqual(
				pending.takeForTarget(replier.info.id, { ended: replier.info }),
				retried
					? []
					: [{ senderSessionId: asker.info.id, targetSessionId: replier.info.id, messageId: "question-retried" }],
				retried
					? "the ask stays answered: the earlier attempt may have delivered its reply"
					: "the ask is still unanswered: its reply never went out",
			);
		});

test("a retry whose recipient left the sender's reach before it arrived is refused, and told the outcome is unknown when an earlier attempt may have arrived", async () => {
	const { setSessionGroups } = await import("../../packages/intercom/broker/group-membership.js");
	const cache = new DeliveredMessageCache();
	const senderSocket = {} as net.Socket;
	const recipientSocket = {} as net.Socket;
	const sender = session("sender-moved", "sender", senderSocket, "stable-sender");
	const recipient: BrokerConnectedSession = {
		...session("recipient-moved", "recipient", recipientSocket, "stable-recipient"),
		acknowledgesReceipt: true,
	};
	const sessions = new Map<string, BrokerConnectedSession>([
		[sender.info.id, sender],
		[recipient.info.id, recipient],
	]);
	const writes: Array<{ socket: net.Socket; message: BrokerMessage }> = [];
	const send = () =>
		handleBrokerSend(
			senderSocket,
			{ type: "send", to: recipient.info.id, message: message("moved-retry", "maybe delivered already") },
			sender.info.id,
			sessions,
			cache,
			(socket, outgoing) => {
				writes.push({ socket, message: outgoing });
				return true;
			},
			new SupervisorChannelCache(),
			new PendingQuestionIndex(),
			undefined,
			undefined,
			new RecipientReceipts<BrokerConnectedSession>(10_000, 20),
		);
	// The first attempt is written to the recipient, which never confirms that it saved it.
	send();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(writes.filter(({ socket }) => socket === recipientSocket).length, 1);
	writes.length = 0;
	// The recipient leaves the sender's reach before the retry arrives.
	setSessionGroups(recipient.info, new Set(["elsewhere"]));
	send();
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(
		writes.filter(({ socket }) => socket === recipientSocket),
		[],
		"the retry is not written to a recipient outside the sender's reach",
	);
	const answer = writes.find(({ socket }) => socket === senderSocket)?.message;
	assert.equal(answer?.type, "delivery_failed", JSON.stringify(answer));
	assert.equal(answer?.type === "delivery_failed" ? answer.outcomeUnknown : undefined, true, JSON.stringify(answer));
});
