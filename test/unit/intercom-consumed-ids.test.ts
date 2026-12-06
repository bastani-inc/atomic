/**
 * A busy session queues each arriving Intercom message and asks, for each one and again when it hands queued ones out,
 * which messages its branch already shows. The answer follows the branch as it grows, moves and resets, and a long
 * session is not read whole for every message.
 */

import assert from "node:assert/strict";
import { SessionManager } from "@bastani/atomic";
import { test, vi } from "vitest";
import { ConsumedIntercomMessages, consumedIntercomMessageIds } from "../../packages/intercom/durable-inbox.js";

/** A long recipient session: reading it whole per arriving message was the stall. */
const SESSION_ENTRIES = 5_000;
/** Messages a busy recipient takes while that session keeps growing. */
const ARRIVALS = 200;

function card(manager: SessionManager, id: string): Promise<string> {
	return manager.appendCustomMessageEntry("intercom_message", `body ${id}`, true, {
		message: { id },
		bodyText: `body ${id}`,
	});
}

function sorted(ids: Iterable<string>): string[] {
	return [...ids].sort();
}

test("the shown messages follow the branch as it grows, moves to an earlier entry and resets", async () => {
	let seed = 7;
	const random = (n: number) => {
		seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
		return seed % n;
	};
	for (let run = 0; run < 20; run++) {
		const manager = SessionManager.inMemory("/project");
		const shown = new ConsumedIntercomMessages(() => manager);
		const ids: string[] = [];
		for (let step = 0; step < 120; step++) {
			const action = random(10);
			if (action < 4) await card(manager, `m-${random(30)}`);
			else if (action < 7) await manager.appendMessage({ role: "user", content: `turn ${step}`, timestamp: step });
			else if (action < 9 && ids.length > 0) await manager.branch(ids[random(ids.length)]!);
			else if (action === 9 && random(4) === 0) await manager.resetLeaf();
			const leaf = manager.getLeafId();
			if (leaf !== null && !ids.includes(leaf)) ids.push(leaf);
			assert.deepEqual(
				sorted(shown.ids()),
				sorted(consumedIntercomMessageIds(manager.getBranch())),
				`run ${run}, step ${step}: the shown messages are those of the current branch`,
			);
		}
	}
});

test("a session that keeps growing is read whole once, not once per arriving message", async () => {
	const manager = SessionManager.inMemory("/project");
	for (let index = 0; index < SESSION_ENTRIES; index++) {
		await manager.appendMessage({ role: "user", content: `turn ${index}`, timestamp: index });
	}
	const shown = new ConsumedIntercomMessages(() => manager);
	const reads = vi.spyOn(manager, "getBranch");
	for (let arrival = 0; arrival < ARRIVALS; arrival++) {
		assert.equal(shown.ids().has(`m-${arrival}`), false);
		await card(manager, `m-${arrival}`);
		assert.equal(shown.ids().has(`m-${arrival}`), true);
	}
	assert.equal(reads.mock.calls.length, 1, "the branch is read whole once, then followed entry by entry");
});

test("another session in the same place is read anew", async () => {
	const first = SessionManager.inMemory("/project");
	const second = SessionManager.inMemory("/project");
	await card(first, "m-first");
	await card(second, "m-second");
	let current = first;
	const shown = new ConsumedIntercomMessages(() => current);
	assert.deepEqual(sorted(shown.ids()), ["m-first"]);
	current = second;
	assert.deepEqual(sorted(shown.ids()), ["m-second"]);
});

test("a session without leaf and entry reads is read whole each time, as before", async () => {
	const manager = SessionManager.inMemory("/project");
	await card(manager, "m-1");
	const session = { getBranch: () => manager.getBranch() };
	const shown = new ConsumedIntercomMessages(() => session);
	assert.deepEqual(sorted(shown.ids()), ["m-1"]);
	await card(manager, "m-2");
	assert.deepEqual(sorted(shown.ids()), ["m-1", "m-2"]);
});
