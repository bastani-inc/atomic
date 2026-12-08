/**
 * A busy session queues each arriving Intercom message and asks, for each one and again when it hands queued ones out,
 * which messages its branch already shows. The answer follows the branch as it grows, moves and resets, and a long
 * session is not read for every message.
 */

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type SessionEntry, SessionManager } from "@bastani/atomic";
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

const COMPACTION_DETAILS = {
	strategy: "verbatim-lines",
	promptVersion: 7,
	parameters: { query: "test" },
	stats: {
		linesBefore: 2,
		linesDeleted: 1,
		linesKept: 1,
		rangeCount: 1,
		tokensBefore: 100,
		tokensAfter: 50,
		percentReduction: 50,
	},
	form: "compacted",
} as const;

test("the shown messages follow the branch as it grows, compacts, moves to an earlier entry, resets and reopens", async () => {
	// mulberry32: a seeded generator whose low bits are as random as its high ones.
	let seed = 7;
	const random = (n: number) => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) % n;
	};
	for (let run = 0; run < 20; run++) {
		let manager = SessionManager.inMemory("/project");
		const shown = new ConsumedIntercomMessages(() => manager);
		let ids: string[] = [];
		for (let step = 0; step < 120; step++) {
			const action = random(12);
			if (action < 4) await card(manager, `m-${random(30)}`);
			else if (action < 7) await manager.appendMessage({ role: "user", content: `turn ${step}`, timestamp: step });
			else if (action < 9 && ids.length > 0) await manager.branch(ids[random(ids.length)]!);
			else if (action === 9 && random(4) === 0) await manager.resetLeaf();
			else if (action === 10) await manager.appendCompaction(`summary ${step}`, null, 100, COMPACTION_DETAILS);
			else if (action === 11 && random(3) === 0) {
				// The same session opened again, with only the tail of its history loaded.
				manager = await SessionManager.open(manager.getSessionStore(), manager.getSessionId(), undefined, {
					history: "tail",
				});
				ids = [];
			}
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

test("questions while the leaf stays put read nothing, and a grown branch is read once", async () => {
	const manager = SessionManager.inMemory("/project");
	for (let index = 0; index < SESSION_ENTRIES; index++) {
		await manager.appendMessage({ role: "user", content: `turn ${index}`, timestamp: index });
	}
	const shown = new ConsumedIntercomMessages(() => manager);
	const reads = vi.spyOn(manager, "getBranch");
	// A batch of messages saved together is admitted one by one with the leaf where the save left it.
	for (let arrival = 0; arrival < ARRIVALS; arrival++) assert.equal(shown.ids().has(`m-${arrival}`), false);
	assert.equal(reads.mock.calls.length, 1, "the branch is read once for the whole batch");
	await card(manager, "m-0");
	for (let arrival = 0; arrival < ARRIVALS; arrival++) assert.equal(shown.ids().has("m-0"), true);
	assert.equal(reads.mock.calls.length, 2, "a grown branch is read once more");
});

/** A session whose branch is whatever `branch` says, as the session manager's own branch reads give it. */
function scripted(sessionId: string, leafId: string, branch: () => SessionEntry[]) {
	return { getSessionId: () => sessionId, getLeafId: () => leafId, hasFullHistory: () => true, getBranch: branch };
}

function shownCard(id: string, entryId: string, parentId: string | null): SessionEntry {
	return {
		type: "custom_message",
		id: entryId,
		parentId,
		timestamp: new Date(0).toISOString(),
		customType: "intercom_message",
		content: `body ${id}`,
		display: true,
		details: { message: { id } },
	};
}

test("another session is read anew, even with the same leaf id", () => {
	const first = scripted("first", "leaf", () => [shownCard("m-first", "leaf", null)]);
	const second = scripted("second", "leaf", () => [shownCard("m-second", "leaf", null)]);
	let current: ReturnType<typeof scripted> = first;
	const shown = new ConsumedIntercomMessages(() => current);
	assert.deepEqual(sorted(shown.ids()), ["m-first"]);
	current = second;
	assert.deepEqual(sorted(shown.ids()), ["m-second"]);
	// One handle that now holds another session.
	let sessionId = "first";
	let entries = [shownCard("m-first", "leaf", null)];
	const handle = { ...first, getSessionId: () => sessionId, getBranch: () => entries };
	const reused = new ConsumedIntercomMessages(() => handle);
	assert.deepEqual(sorted(reused.ids()), ["m-first"]);
	sessionId = "second";
	entries = [shownCard("m-second", "leaf", null)];
	assert.deepEqual(sorted(reused.ids()), ["m-second"]);
});

test("a branch that no longer starts with the entries last read is read whole", () => {
	const root = shownCard("m-root", "root", null);
	const leaf = shownCard("m-leaf", "leaf", "root");
	// The session's own branch read decides the path: here the leaf's recorded parent is not the entry before it.
	let leafId = "leaf";
	let branch: SessionEntry[] = [root, leaf];
	const session = { ...scripted("s", "leaf", () => branch), getLeafId: () => leafId };
	const shown = new ConsumedIntercomMessages(() => session);
	assert.deepEqual(sorted(shown.ids()), ["m-leaf", "m-root"]);
	const repaired = shownCard("m-repaired", "repaired", null);
	const next = shownCard("m-next", "next", "leaf");
	leafId = "next";
	branch = [repaired, leaf, next];
	assert.deepEqual(sorted(shown.ids()), ["m-leaf", "m-next", "m-repaired"]);
});

test("a partly loaded history is read again for each question, since it can change under the same leaf", () => {
	const root = shownCard("m-root", "root", null);
	const leaf = shownCard("m-leaf", "leaf", "root");
	let branch: SessionEntry[] = [root, leaf];
	const session = { ...scripted("s", "leaf", () => branch), hasFullHistory: () => false };
	const shown = new ConsumedIntercomMessages(() => session);
	assert.deepEqual(sorted(shown.ids()), ["m-leaf", "m-root"]);
	// The window was trimmed: the branch now starts later, with the same leaf.
	branch = [leaf];
	assert.deepEqual(sorted(shown.ids()), ["m-leaf"]);
	// It was loaded further: an earlier card is on the branch again.
	branch = [shownCard("m-earlier", "earlier", null), root, leaf];
	assert.deepEqual(sorted(shown.ids()), ["m-earlier", "m-leaf", "m-root"]);
});

test("a history replaced by another file of the same session, ending at the same leaf id, is read anew", async () => {
	const manager = SessionManager.inMemory("/project");
	const shown = new ConsumedIntercomMessages(() => manager);
	const directory = await mkdtemp(join(tmpdir(), "intercom-shown-replaced-"));
	try {
		// One file of the session: a single card under the same entry id in each.
		const history = async (name: string, id: string) => {
			const path = join(directory, name);
			const header = {
				type: "session",
				version: 4,
				id: manager.getSessionId(),
				createdAt: "2026-12-06T00:00:00Z",
				cwd: "/project",
			};
			await writeFile(path, `${JSON.stringify(header)}\n${JSON.stringify(shownCard(id, "leaf", null))}\n`);
			return path;
		};
		await manager.setSessionFile(await history("first.jsonl", "m-first"));
		assert.deepEqual(sorted(shown.ids()), ["m-first"]);
		await manager.setSessionFile(await history("second.jsonl", "m-second"));
		assert.equal(manager.getLeafId(), "leaf");
		assert.deepEqual(sorted(shown.ids()), ["m-second"]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("after the session is deleted from its store, a card kept only in memory and a move back give the branch's messages", async () => {
	const manager = SessionManager.inMemory("/project");
	const shown = new ConsumedIntercomMessages(() => manager);
	const leaf = await card(manager, "m-1");
	assert.deepEqual(sorted(shown.ids()), ["m-1"]);
	await manager.getSessionStore().delete(manager.getSessionId());
	await assert.rejects(card(manager, "m-2"));
	// Kept only in memory: the saved sequence number stays where it was.
	await card(manager, "m-3");
	await manager.branch(leaf);
	assert.deepEqual(sorted(shown.ids()), ["m-1"]);
	await card(manager, "m-4");
	assert.deepEqual(sorted(shown.ids()), ["m-1", "m-4"]);
});

test("a session without a leaf read is read whole each time, as before", async () => {
	const manager = SessionManager.inMemory("/project");
	await card(manager, "m-1");
	const session = { getBranch: () => manager.getBranch() };
	const shown = new ConsumedIntercomMessages(() => session);
	assert.deepEqual(sorted(shown.ids()), ["m-1"]);
	await card(manager, "m-2");
	assert.deepEqual(sorted(shown.ids()), ["m-1", "m-2"]);
});
