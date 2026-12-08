import assert from "node:assert/strict";
import { test } from "vitest";
import { reservationKeyFor, returnAddressOf } from "../../packages/intercom/broker/multinode-state-store.js";
import {
	registerBrokerLeaseStoreConformance,
	registerCrossNodeHeldRoundTripConformance,
	registerCrossNodeRoundTripConformance,
	registerHeldSendStoreConformance,
	registerIdOwnerConformance,
	registerKnownSessionStoreConformance,
	registerOutboxStoreConformance,
	registerPendingAskStoreConformance,
	registerReleasedAskStoreConformance,
	registerReplyRouteClaimConformance,
	registerRestoringReservationStoreConformance,
	registerReturningSessionConformance,
	registerSentMessageAuthorityConformance,
	registerWakeUpBusConformance,
} from "../helpers/intercom-multinode-contract.js";
import {
	openMemoryHeldSendFixture,
	openMemoryKnownSessionFixture,
	openMemoryLeaseStoreFixture,
	openMemoryOutboxFixture,
	openMemoryPendingAskFixture,
	openMemoryReleasedAskFixture,
	openMemoryReplyRouteFixture,
	openMemoryRestoringReservationFixture,
	openMemorySentMessageFixture,
	openMemoryWakeUpBusFixture,
} from "../helpers/intercom-multinode-memory-reference.js";
import { useTemporaryAgentDir } from "../helpers/temporary-agent-dir.js";

useTemporaryAgentDir();

registerBrokerLeaseStoreConformance(test, "memory reference", openMemoryLeaseStoreFixture);
registerOutboxStoreConformance(test, "memory reference", openMemoryOutboxFixture);
registerHeldSendStoreConformance(test, "memory reference", openMemoryHeldSendFixture);
registerRestoringReservationStoreConformance(test, "memory reference", openMemoryRestoringReservationFixture);
registerPendingAskStoreConformance(test, "memory reference", openMemoryPendingAskFixture);
registerReplyRouteClaimConformance(test, "memory reference", openMemoryReplyRouteFixture);
registerReleasedAskStoreConformance(test, "memory reference", openMemoryReleasedAskFixture);
registerSentMessageAuthorityConformance(test, "memory reference", openMemorySentMessageFixture);
registerWakeUpBusConformance(test, "memory reference", openMemoryWakeUpBusFixture);
registerKnownSessionStoreConformance(test, "memory reference", openMemoryKnownSessionFixture);
registerReturningSessionConformance(test, "memory reference", async () => {
	const leases = await openMemoryLeaseStoreFixture();
	const bus = await openMemoryWakeUpBusFixture();
	const wakes = await bus.connect();
	const knownSessions = await openMemoryKnownSessionFixture(leases.returnAddressHolders);
	const outbox = await openMemoryOutboxFixture(leases.presenceHolder, (brokerId, version, targetIdentity) =>
		wakes.publish({ brokerId, reason: "outbox", version, targetIdentity }),
	);
	return {
		connect: async () => ({
			leases: await leases.connect(),
			knownSessions: await knownSessions.connect(),
			outbox: await outbox.connect(),
			bus: await bus.connect(),
		}),
		close: () => bus.close(),
	};
});
registerIdOwnerConformance(test, "memory reference", async () =>
	openMemoryKnownSessionFixture((await openMemoryLeaseStoreFixture()).returnAddressHolders),
);
registerCrossNodeRoundTripConformance(test, "memory reference", {
	openOutbox: openMemoryOutboxFixture,
	openPendingAsks: openMemoryPendingAskFixture,
	openBus: openMemoryWakeUpBusFixture,
});
registerCrossNodeHeldRoundTripConformance(test, "memory reference", {
	openReservations: openMemoryRestoringReservationFixture,
	openHeldSends: openMemoryHeldSendFixture,
	openOutbox: openMemoryOutboxFixture,
	openBus: openMemoryWakeUpBusFixture,
});

test("reservationKeyFor is the lowercase hex SHA-256 of the capability, never the capability", () => {
	assert.equal(reservationKeyFor("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
	const capability = "3f0c7a52-9b1e-4c6d-8f2a-1d4e5b6c7a8f.c2lnbmF0dXJl";
	const key = reservationKeyFor(capability);
	assert.match(key, /^[0-9a-f]{64}$/);
	assert.ok(!key.includes(capability.split(".")[0]!));
});

test("a delivery identity names a return address only when the session registered with one", () => {
	assert.equal(returnAddressOf(JSON.stringify(["return", "host-session", "crew"])), "host-session");
	assert.equal(returnAddressOf(JSON.stringify(["session", "intercom-id"])), undefined);
	assert.equal(returnAddressOf(JSON.stringify(["return", 7, "crew"])), undefined);
	assert.equal(returnAddressOf(JSON.stringify({ 0: "return", 1: "host-session" })), undefined);
	assert.equal(returnAddressOf("not an identity"), undefined);
});
