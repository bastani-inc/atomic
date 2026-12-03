import assert from "node:assert/strict";
import { afterEach, describe, test } from "vitest";
import type { BrokerConnectedSession } from "../../packages/intercom/broker/send-handler.js";
import type { BrokerOutboundFrame } from "../../packages/intercom/broker/socket-writes.js";
import {
	BUS_POLL_INTERVAL_MS,
	cleanups,
	cluster,
	framesOf,
	message,
	messageFrames,
	type Node,
	outcomeOf,
	runCleanups,
	waitFor,
} from "./intercom-multinode-broker-routing-helpers.js";

afterEach(() => runCleanups());

const SETTLE_MS = 15 * BUS_POLL_INTERVAL_MS;
const UNTOUCHED = "the other session gets nothing addressed to the asker";

function registeringUnderTheIdOf(node: Node, original: BrokerConnectedSession, name: string) {
	const returnAddress = `${name}-return-address`;
	const answered = Promise.withResolvers<void>();
	cleanups.push(async () => answered.resolve());
	const knownSessions = node.opened.state.knownSessions;
	const bind = knownSessions.bind.bind(knownSessions);
	Object.assign(knownSessions, {
		bind: async (...args: Parameters<typeof bind>) => {
			if (args[1] === returnAddress) await answered.promise;
			return bind(...args);
		},
	});
	const registered = node.connect(name, { id: original.info.id, returnAddress });
	const session = node.sessions.get(original.info.id);
	assert.ok(session !== undefined && session.registrationReturnAddress === returnAddress);
	return { session, answer: () => answered.resolve(), registered };
}

function outcomesOf(session: BrokerConnectedSession, askId: string): BrokerOutboundFrame[] {
	return framesOf(session).filter((frame) => frame.type === "message" && frame.message.replyTo === askId);
}

async function settled(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
}

const routes = [
	"here, after the session under the asker's id began registering",
	"in the shared state, before it",
] as const;
const outcomes = ["reply", "failure, as the recipient ends"] as const;
const askers = ["connected to another broker", "away until the outcome is decided"] as const;
const corpus = routes.flatMap((route) =>
	outcomes.flatMap((outcome) => askers.map((asker) => ({ route, outcome, asker }))),
);

describe("an ask's outcome and a session registering under its asker's id with another return address", () => {
	test.each(corpus)(
		"the ask's route kept $route, its $outcome, its asker $asker: the outcome reaches the asker once, never the other session (#7004)",
		async ({ route, outcome, asker: askerState }) => {
			const [a, b] = await cluster(2, undefined, { departFenced: true });
			const asker = await b!.connect("asker");
			const recipient = await a!.connect("recipient");
			const ask = message({ expectsReply: true });
			let other =
				route === "in the shared state, before it" ? undefined : registeringUnderTheIdOf(a!, asker, "other");

			b!.send(asker, recipient.info.id, ask);
			await waitFor(() => messageFrames(recipient, ask.id)[0]);
			a!.router.received(recipient, ask.id);
			assert.equal((await waitFor(() => outcomeOf(asker, ask.id))).type, "delivered");
			other ??= registeringUnderTheIdOf(a!, asker, "other");

			if (askerState === "away until the outcome is decided") {
				b!.sessions.delete(asker.info.id);
				b!.router.sessionLeft(asker, undefined, false);
			}
			if (outcome === "reply") {
				const reply = message({ replyTo: ask.id, content: { text: "answer" } });
				a!.send(recipient, asker.info.id, reply, { requirePendingReply: true, expectedRecipientId: asker.info.id });
				await waitFor(() =>
					outcomesOf(other.session, ask.id).length > 0 ||
					outcomesOf(asker, ask.id).length > 0 ||
					outcomeOf(recipient, reply.id) !== undefined
						? true
						: undefined,
				);
				assert.deepEqual(outcomesOf(other.session, ask.id), [], UNTOUCHED);
				if (askerState === "connected to another broker") {
					await waitFor(() => outcomesOf(asker, ask.id)[0]);
					b!.router.received(asker, reply.id);
				}
				const answered = await waitFor(() => outcomeOf(recipient, reply.id));
				assert.notEqual(answered.type, "delivery_failed", JSON.stringify(answered));
			} else a!.leave(recipient);
			await settled();
			assert.deepEqual(outcomesOf(other.session, ask.id), [], UNTOUCHED);

			const back =
				askerState === "connected to another broker"
					? asker
					: await b!.connect("asker", { id: asker.info.id, returnAddress: asker.registrationReturnAddress! });
			await waitFor(() => (outcomesOf(back, ask.id).length > 0 ? true : undefined));
			await settled();
			assert.equal(outcomesOf(back, ask.id).length, 1, "the asker gets its outcome once");
			assert.deepEqual(outcomesOf(other.session, ask.id), [], UNTOUCHED);

			other.answer();
			await other.registered;
			await waitFor(() => (a!.fenced.includes(other.session) ? true : undefined));
			assert.equal(
				a!.sessions.get(asker.info.id),
				undefined,
				"once its binding is checked, the other session is disconnected",
			);
		},
	);
});
