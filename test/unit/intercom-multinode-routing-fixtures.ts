import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { vi } from "vitest";
import type { WakeUpBus } from "../../packages/intercom/broker/wake-up-bus.js";
import { normalizeGroup } from "../../packages/intercom/group.js";
import {
	CROSS_NODE_WAIT_MS,
	cluster,
	framesOf,
	message,
	waitFor,
} from "./intercom-multinode-broker-routing-helpers.js";

export async function holdSendForRestoringChild(wrapBus?: (node: number, bus: WakeUpBus) => WakeUpBus) {
	const [a, b] = await cluster(2, wrapBus);
	const sender = await a!.connect("sender", { group: "crew" });
	const supervisor = await b!.connect("supervisor", { group: "crew" });
	const capability = `${randomUUID()}.capability`;
	b!.router.restoringReserved(capability, supervisor.info.id, "restored-child", normalizeGroup("crew"), [], false);
	await vi.waitFor(
		async () => {
			const lookup = await a!.opened.state.reservations.lookup(
				"restored-child",
				{ sessionId: sender.info.id, groups: [normalizeGroup("crew")] },
				30_000,
			);
			assert.equal(lookup.status, "reserved");
		},
		{ timeout: CROSS_NODE_WAIT_MS },
	);
	const sent = message();
	a!.send(sender, "restored-child", sent, { awaitRestoringRecipient: true });
	await waitFor(() => framesOf(sender).find((frame) => frame.type === "send_held" && frame.messageId === sent.id));
	const connectChild = () =>
		b!.connect("restored-child", { group: "crew", supervisorId: supervisor.info.id, consumed: { capability } });
	return { a: a!, b: b!, sender, sent, connectChild };
}
