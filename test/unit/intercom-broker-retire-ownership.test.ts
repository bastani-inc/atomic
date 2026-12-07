import assert from "node:assert/strict";
import { join } from "node:path";
import { afterAll, afterEach, test, vi } from "vitest";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

/**
 * A broker drops what the store of messages for subagents that ended kept, and hands on its start lock, only while it
 * still owns its Intercom directory's records: a newer broker that took the directory over keeps what it serves.
 */

const renames = vi.hoisted(() => ({ refuseOnce: undefined as string | undefined }));

// The first rename of the path a test names is refused as Windows refuses one a scanner holds open.
vi.mock("fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("fs")>();
	const renameSync = ((from: string, to: string) => {
		if (renames.refuseOnce !== undefined && String(from) === renames.refuseOnce) {
			renames.refuseOnce = undefined;
			throw Object.assign(new Error(`EPERM: operation not permitted, rename '${from}'`), { code: "EPERM" });
		}
		actual.renameSync(from, to);
	}) as typeof actual.renameSync;
	return { ...actual, default: { ...actual, renameSync }, renameSync };
});

const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
const { renameCheckedWithRetry } = await import("../../packages/intercom/broker/rename-retry.js");
const { openLocalEndedChildQueueStore } = await import("../../packages/intercom/broker/sql-ended-child-queue-store.js");

const root = makeTempDirectory("ic-retire-ownership-");
afterAll(() => removeTempDirectory(root));
afterEach(() => {
	renames.refuseOnce = undefined;
});

test("a checked rename refused for a moment is not made once what allowed it stops holding while it waits to try again", async () => {
	const from = join(root, "staged");
	const to = join(root, "published");
	fs.mkdirSync(from);
	renames.refuseOnce = from;
	let owned = true;
	const attempt = renameCheckedWithRetry(from, to, () => owned, { platform: "win32" });
	// The refusal came; while the retry waits, a newer broker takes the directory over.
	await new Promise((resolve) => setImmediate(resolve));
	owned = false;
	assert.equal(await attempt, false, "the rename gives up without renaming");
	assert.equal(fs.existsSync(from), true);
	assert.equal(fs.existsSync(to), false);
});

test("a checked rename refused for a moment is made on a later try while what allowed it still holds", async () => {
	const from = join(root, "staged-kept");
	const to = join(root, "published-kept");
	fs.mkdirSync(from);
	renames.refuseOnce = from;
	assert.equal(await renameCheckedWithRetry(from, to, () => true, { platform: "win32" }), true);
	assert.equal(fs.existsSync(to), true);
});

test("a store opened to be retired by a broker that no longer owns its records drops nothing: the next broker loads the message it kept", async () => {
	const path = join(root, "ended-child-queue.sqlite");
	const first = await openLocalEndedChildQueueStore(path, "broker-earlier");
	const id = first.id;
	const request = {
		type: "send",
		to: "kept-child-1",
		message: { id: "kept-message", content: { text: "kept" } },
	};
	const sender = { info: { id: "peer", name: "peer" } };
	assert.equal(
		await first.add({
			messageId: "kept-message",
			ownerSessionId: "owner-session",
			ownerHost: "owner-host",
			childKey: "kept-child-1",
			child: {
				childName: "kept-child-1",
				group: "default",
				aliases: [],
				childId: "kept-child-1:0",
				outcome: "stopped",
				messages: "hold",
			},
			sender,
			request,
			requestJson: JSON.stringify(request),
			senderJson: JSON.stringify(sender),
			bytes: 1024,
			queuedAt: 1,
		}),
		"added",
	);
	await first.close();

	await assert.rejects(
		openLocalEndedChildQueueStore(path, "broker-stale", true, { stillOwned: () => false }),
		/no longer this broker's/,
	);

	const again = await openLocalEndedChildQueueStore(path, "broker-newer");
	try {
		assert.equal(again.id, id, "the store keeps the identity its rows are kept under");
		const { rows } = await again.load();
		assert.deepEqual(
			rows.map((row) => [
				row.messageId,
				row.childKey,
				(row.request as { message?: { content?: { text?: string } } }).message?.content?.text,
			]),
			[["kept-message", "kept-child-1", "kept"]],
		);
	} finally {
		await again.close();
	}
});
