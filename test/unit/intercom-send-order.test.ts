import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "vitest";
import { SendOrder } from "../../packages/intercom/send-order.js";

test("a call whose turn came does not write if an earlier call has to write again before it resumes", async () => {
	const order = new SendOrder();
	const first = order.take();
	const second = order.take();
	const connection = { isConnected: () => true };
	let ready = false;
	const waiting = second.ready(connection).then(() => {
		ready = true;
	});
	first.wrote(connection);
	first.rewrite();
	await setImmediate();
	assert.equal(ready, false, "the second call waits for the first call's new write");
	first.wrote(connection);
	await waiting;
	assert.equal(second.mayWrite(connection), true);
});

test("a call waiting on a connection that is lost stops waiting so it can connect again", async () => {
	const order = new SendOrder();
	const first = order.take();
	const second = order.take();
	let live = true;
	const lost = { isConnected: () => live };
	const waiting = second.ready(lost);
	live = false;
	first.wrote({ isConnected: () => true });
	await waiting;
	assert.equal(second.mayWrite(lost), false, "it resolves on the loss, not because it may write there");
});
