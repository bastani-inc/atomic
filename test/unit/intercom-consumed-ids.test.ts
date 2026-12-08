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
import {
	ConsumedIntercomMessages,
	consumedIntercomMessageIds,
	DurableInbox,
	INTERCOM_INBOX_ENTRY,
	SavedIntercomMessages,
	savedIntercomMessageIds,
} from "../../packages/intercom/durable-inbox.js";
import { admittedIntercomMessageId } from "../../packages/intercom/lifecycle.js";
import {
	INTERCOM_ASK_CLOSED_ENTRY,
	PendingInboundAsks,
	ReplyTracker,
	restorePendingInboundAsks,
} from "../../packages/intercom/reply-tracker.js";
import { INTERCOM_SESSION_IDENTITY_ENTRY } from "../../packages/intercom/session-identity.js";
import type { Message, SessionInfo } from "../../packages/intercom/types.js";

const sessionActiveBranch = Symbol.for("@bastani/atomic/session-manager/active-branch@1");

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

test("questions while the leaf stays put read nothing, and a grown branch only scans new entries", async () => {
	const manager = SessionManager.inMemory("/project");
	for (let index = 0; index < SESSION_ENTRIES; index++) {
		await manager.appendMessage({ role: "user", content: `turn ${index}`, timestamp: index });
	}
	const shown = new ConsumedIntercomMessages(() => manager);
	const copies = vi.spyOn(manager, "getBranch");
	const liveReads = vi.spyOn(manager as unknown as Record<symbol, () => readonly SessionEntry[]>, sessionActiveBranch);
	// A batch of messages saved together is admitted one by one with the leaf where the save left it.
	for (let arrival = 0; arrival < ARRIVALS; arrival++) assert.equal(shown.ids().has(`m-${arrival}`), false);
	assert.equal(copies.mock.calls.length, 0, "the active branch view avoids copying the branch array");
	assert.equal(liveReads.mock.calls.length, 1, "the active branch view is read once for the whole batch");
	await card(manager, "m-0");
	for (let arrival = 0; arrival < ARRIVALS; arrival++) assert.equal(shown.ids().has("m-0"), true);
	assert.equal(copies.mock.calls.length, 0, "a grown branch still avoids copying the branch array");
	assert.equal(liveReads.mock.calls.length, 2, "a grown branch is read once more");

	// A session with change-version but without the active-branch view falls back to getBranch, reading once per change.
	const changeVersionSym = Symbol.for("@bastani/atomic/session-manager/change-version@1");
	const fallback = {
		getBranch: () => manager.getBranch(),
		getSessionId: () => manager.getSessionId(),
		getLeafId: () => manager.getLeafId(),
		hasFullHistory: () => manager.hasFullHistory(),
		[changeVersionSym]: () => (manager as unknown as Record<symbol, () => number>)[changeVersionSym]!(),
	};
	const fallbackReads = vi.spyOn(fallback, "getBranch");
	const shownFallback = new ConsumedIntercomMessages(() => fallback);
	for (let arrival = 0; arrival < ARRIVALS; arrival++) assert.equal(shownFallback.ids().has("m-0"), true);
	assert.equal(fallbackReads.mock.calls.length, 1, "fallback reads the branch once for the whole batch");
	await card(manager, "m-1");
	for (let arrival = 0; arrival < ARRIVALS; arrival++) assert.equal(shownFallback.ids().has("m-1"), true);
	assert.equal(fallbackReads.mock.calls.length, 2, "fallback reads a grown branch once more");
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

function peerSession(id: string): SessionInfo {
	return { id, name: id, cwd: "/project", model: "test", pid: 1, startedAt: 1, lastActivity: 1 };
}

function peerMessage(id: string, expectsReply = false): Message {
	return { id, timestamp: 1, content: { text: `text ${id}` }, ...(expectsReply ? { expectsReply: true } : {}) };
}

test("SavedIntercomMessages matches savedIntercomMessageIds across appends, branches, compactions, resets and reopens", async () => {
	let seed = 19;
	const random = (n: number) => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) % n;
	};
	for (let run = 0; run < 20; run++) {
		let manager = SessionManager.inMemory("/project");
		const saved = new SavedIntercomMessages(() => manager);
		let ids: string[] = [];
		for (let step = 0; step < 120; step++) {
			const action = random(12);
			if (action < 4) {
				await manager.appendCustomEntry(INTERCOM_INBOX_ENTRY, {
					message: peerMessage(`s-${random(30)}`),
					from: peerSession("peer-a"),
					receivedAt: step,
				});
			} else if (action < 7) {
				await manager.appendMessage({ role: "user", content: `turn ${step}`, timestamp: step });
			} else if (action < 9 && ids.length > 0) {
				await manager.branch(ids[random(ids.length)]!);
			} else if (action === 9 && random(4) === 0) {
				await manager.resetLeaf();
			} else if (action === 10) {
				await manager.appendCompaction(`summary ${step}`, null, 100, COMPACTION_DETAILS);
			} else if (action === 11 && random(3) === 0) {
				manager = await SessionManager.open(manager.getSessionStore(), manager.getSessionId(), undefined, {
					history: "tail",
				});
				ids = [];
			}
			const leaf = manager.getLeafId();
			if (leaf !== null && !ids.includes(leaf)) ids.push(leaf);
			assert.deepEqual(
				sorted(saved.ids()),
				sorted(savedIntercomMessageIds(manager.getBranch())),
				`run ${run}, step ${step}: saved ids match full scan`,
			);
		}
	}
});

test("DurableInbox with savedIds avoids copying or rescanning prior branch entries on arrival batches", async () => {
	const manager = SessionManager.inMemory("/project");
	for (let index = 0; index < 1_000; index++) {
		await manager.appendMessage({ role: "user", content: `turn ${index}`, timestamp: index });
	}
	const saved = new SavedIntercomMessages(() => manager);
	const copies = vi.spyOn(manager, "getBranch");
	const inbox = new DurableInbox({
		durable: () => true,
		entries: () => manager.getBranch(),
		savedIds: () => saved.ids(),
		append: async (records) => {
			await manager.appendCustomEntries(
				records.map((record) => ({ customType: INTERCOM_INBOX_ENTRY, data: record })),
			);
		},
		appendHandled: async () => {},
	});
	const peer = peerSession("peer-1");
	assert.equal(await inbox.receive(peer, peerMessage("msg-1"), undefined, () => {}), "fresh");
	assert.equal(await inbox.receive(peer, peerMessage("msg-1"), undefined, () => {}), "redelivered");
	assert.equal(await inbox.receive(peer, peerMessage("msg-2"), undefined, () => {}), "fresh");
	assert.equal(copies.mock.calls.length, 0, "DurableInbox with savedIds never copies the branch");
	assert.deepEqual(sorted(saved.ids()), ["msg-1", "msg-2"]);
});

test("PendingInboundAsks matches restorePendingInboundAsks across appends, replies, closes, branches, resets and reopens", async () => {
	let seed = 42;
	const random = (n: number) => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) % n;
	};
	for (let run = 0; run < 20; run++) {
		let manager = SessionManager.inMemory("/project");
		const pending = new PendingInboundAsks();
		let ids: string[] = [];
		const tracker = new ReplyTracker();
		for (let step = 0; step < 120; step++) {
			const action = random(14);
			if (action === 0) {
				await manager.appendCustomEntry(INTERCOM_SESSION_IDENTITY_ENTRY, { sessionId: manager.getSessionId() });
			} else if (action === 1) {
				await manager.appendCustomEntry(INTERCOM_SESSION_IDENTITY_ENTRY, { sessionId: "other-session" });
			} else if (action < 5) {
				const id = `ask-${random(12)}`;
				await manager.appendCustomMessageEntry("intercom_message", `ask ${id}`, true, {
					from: peerSession(`sender-${random(4)}`),
					message: peerMessage(id, true),
					...(random(5) === 0 ? { historyOnly: true } : {}),
				});
			} else if (action < 7) {
				await manager.appendCustomEntry("intercom_sent", {
					message: { text: "reply", replyTo: `ask-${random(12)}` },
				});
			} else if (action < 9) {
				const closedId = `ask-${random(12)}`;
				await manager.appendCustomEntry(
					INTERCOM_ASK_CLOSED_ENTRY,
					random(2) === 0
						? { messageId: closedId, reason: "closed" }
						: { messageIds: [closedId, `ask-${random(12)}`], reason: "sender-ended" },
				);
			} else if (action === 9 && ids.length > 0) {
				await manager.branch(ids[random(ids.length)]!);
			} else if (action === 10 && random(3) === 0) {
				await manager.resetLeaf();
			} else if (action === 11) {
				await manager.appendCompaction(`summary ${step}`, null, 100, COMPACTION_DETAILS);
			} else if (action === 12 && random(3) === 0) {
				manager = await SessionManager.open(manager.getSessionStore(), manager.getSessionId(), undefined, {
					history: "tail",
				});
				ids = [];
			} else {
				await manager.appendMessage({ role: "user", content: `turn ${step}`, timestamp: step });
			}
			const leaf = manager.getLeafId();
			if (leaf !== null && !ids.includes(leaf)) ids.push(leaf);

			const outside = random(4) === 0 ? [`ask-${random(12)}`] : [];
			// Compare against full uncached restorePendingInboundAsks on a fresh tracker and on a reset/reused tracker.
			const expectedTracker = new ReplyTracker();
			restorePendingInboundAsks(expectedTracker, manager.getBranch(), manager.getSessionId(), () => outside);

			if (random(3) === 0) tracker.reset();
			const preExisting = tracker.listPending().map((context) => context.message.id);
			const expectedOnReused = new ReplyTracker();
			for (const id of preExisting) {
				const existing = tracker.listPending().find((context) => context.message.id === id)!;
				expectedOnReused.recordIncomingMessage(existing.from, existing.message, existing.receivedAt);
			}
			restorePendingInboundAsks(expectedOnReused, manager.getBranch(), manager.getSessionId(), () => outside);

			pending.restore(tracker, manager, () => outside);
			assert.deepEqual(
				tracker
					.listPending()
					.map((context) => context.message.id)
					.sort(),
				expectedOnReused
					.listPending()
					.map((context) => context.message.id)
					.sort(),
				`run ${run}, step ${step}: reused tracker pending asks match full restore`,
			);

			const freshTracker = new ReplyTracker();
			pending.restore(freshTracker, manager, () => outside);
			assert.deepEqual(
				freshTracker
					.listPending()
					.map((context) => context.message.id)
					.sort(),
				expectedTracker
					.listPending()
					.map((context) => context.message.id)
					.sort(),
				`run ${run}, step ${step}: fresh tracker pending asks match full restore`,
			);
		}
	}
});

test("PendingInboundAsks only scans newly appended entries on subsequent turns", async () => {
	const manager = SessionManager.inMemory("/project");
	await manager.appendCustomEntry(INTERCOM_SESSION_IDENTITY_ENTRY, { sessionId: manager.getSessionId() });
	for (let index = 0; index < 1_000; index++) {
		await manager.appendMessage({ role: "user", content: `turn ${index}`, timestamp: index });
	}
	const liveBranch = (manager as unknown as Record<symbol, () => readonly SessionEntry[]>)[sessionActiveBranch]!();
	let prefixReads = 0;
	const initialLen = liveBranch.length;
	const proxiedBranch = new Proxy(liveBranch, {
		get(target, prop, receiver) {
			if (typeof prop === "string") {
				const idx = Number(prop);
				if (Number.isInteger(idx) && idx >= 0 && idx < initialLen) prefixReads++;
			}
			return Reflect.get(target, prop, receiver);
		},
	});
	const changeVersionSym = Symbol.for("@bastani/atomic/session-manager/change-version@1");
	const session = {
		getBranch: () => {
			throw new Error("should not call getBranch when active-branch view is available");
		},
		getSessionId: () => manager.getSessionId(),
		getLeafId: () => manager.getLeafId(),
		hasFullHistory: () => manager.hasFullHistory(),
		[changeVersionSym]: () => (manager as unknown as Record<symbol, () => number>)[changeVersionSym]!(),
		[sessionActiveBranch]: () => proxiedBranch,
	};

	const pending = new PendingInboundAsks();
	const tracker = new ReplyTracker();
	pending.restore(tracker, session);
	assert.equal(prefixReads, initialLen, "first restore scans the initial branch once");

	prefixReads = 0;
	for (let turn = 0; turn < 20; turn++) {
		await manager.appendMessage({ role: "user", content: `new-${turn}`, timestamp: 10_000 + turn });
		pending.restore(tracker, session);
	}
	assert.equal(prefixReads, 0, "subsequent turns read zero entries from the previously scanned prefix");

	await manager.appendCustomMessageEntry("intercom_message", "ask-new", true, {
		from: peerSession("peer-1"),
		message: peerMessage("ask-new", true),
	});
	pending.restore(tracker, session);
	assert.equal(prefixReads, 0, "discovering a newly appended ask still reads zero prefix entries");
	assert.deepEqual(
		tracker.listPending().map((context) => context.message.id),
		["ask-new"],
	);
});

test("PendingInboundAsks detects replaced history at the same leaf id and partial-history trims", async () => {
	const manager = SessionManager.inMemory("/project");
	const pending = new PendingInboundAsks();
	const directory = await mkdtemp(join(tmpdir(), "intercom-pending-replaced-"));
	try {
		const writeHistory = async (name: string, askId: string) => {
			const path = join(directory, name);
			const header = {
				type: "session",
				version: 4,
				id: manager.getSessionId(),
				createdAt: "2026-12-06T00:00:00Z",
				cwd: "/project",
			};
			const reg = {
				type: "custom",
				id: "reg",
				parentId: null,
				timestamp: "2026-12-06T00:00:01Z",
				customType: INTERCOM_SESSION_IDENTITY_ENTRY,
				data: { sessionId: manager.getSessionId() },
			};
			const inbox = {
				type: "custom",
				id: "inbox",
				parentId: "reg",
				timestamp: "2026-12-06T00:00:01.500Z",
				customType: INTERCOM_INBOX_ENTRY,
				data: { from: peerSession("peer-a"), message: peerMessage(`inbox-${askId}`), receivedAt: 1 },
			};
			const ask = {
				type: "custom_message",
				id: "leaf",
				parentId: "inbox",
				timestamp: "2026-12-06T00:00:02Z",
				customType: "intercom_message",
				content: askId,
				display: true,
				details: { from: peerSession("peer-a"), message: peerMessage(askId, true) },
			};
			await writeFile(
				path,
				`${JSON.stringify(header)}\n${JSON.stringify(reg)}\n${JSON.stringify(inbox)}\n${JSON.stringify(ask)}\n`,
			);
			return path;
		};
		await manager.setSessionFile(await writeHistory("first.jsonl", "ask-first"));
		const firstTracker = new ReplyTracker();
		pending.restore(firstTracker, manager);
		assert.deepEqual(
			firstTracker.listPending().map((c) => c.message.id),
			["ask-first"],
		);

		await manager.setSessionFile(await writeHistory("second.jsonl", "ask-second"));
		assert.equal(manager.getLeafId(), "leaf");
		const secondTracker = new ReplyTracker();
		pending.restore(secondTracker, manager);
		assert.deepEqual(
			secondTracker.listPending().map((c) => c.message.id),
			["ask-second"],
		);

		// Mixed-version fallback: a SessionManager behind only the declared interface (no internal symbols)
		// must not treat two undefined change versions as fresh when setSessionFile replaces the history at the same leaf.
		const declaredOnly = {
			getBranch: () => manager.getBranch(),
			getSessionId: () => manager.getSessionId(),
			getLeafId: () => manager.getLeafId(),
			hasFullHistory: () => manager.hasFullHistory(),
		};
		const pendingFallback = new PendingInboundAsks();
		const savedFallback = new SavedIntercomMessages(() => declaredOnly);
		const consumedFallback = new ConsumedIntercomMessages(() => declaredOnly);

		await manager.setSessionFile(await writeHistory("first.jsonl", "ask-first"));
		const fallbackFirst = new ReplyTracker();
		pendingFallback.restore(fallbackFirst, declaredOnly);
		assert.deepEqual(
			fallbackFirst.listPending().map((c) => c.message.id),
			["ask-first"],
		);
		assert.deepEqual(sorted(consumedFallback.ids()), ["ask-first"]);
		assert.deepEqual(sorted(savedFallback.ids()), ["inbox-ask-first"]);

		await manager.setSessionFile(await writeHistory("second.jsonl", "ask-second"));
		assert.equal(declaredOnly.getLeafId(), "leaf");
		const fallbackSecond = new ReplyTracker();
		pendingFallback.restore(fallbackSecond, declaredOnly);
		assert.deepEqual(
			fallbackSecond.listPending().map((c) => c.message.id),
			["ask-second"],
		);
		assert.deepEqual(sorted(consumedFallback.ids()), ["ask-second"]);
		assert.deepEqual(sorted(savedFallback.ids()), ["inbox-ask-second"]);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("admittedIntercomMessageId uses getEntry without scanning getEntries, and falls back when absent", async () => {
	const manager = SessionManager.inMemory("/project");
	for (let index = 0; index < 200; index++) {
		await manager.appendMessage({ role: "user", content: `turn ${index}`, timestamp: index });
	}
	const entryId = await card(manager, "msg-42");
	const getEntriesSpy = vi.spyOn(manager, "getEntries");
	const getEntrySpy = vi.spyOn(manager, "getEntry");
	const reconciliation = {
		role: "custom",
		customType: "atomic:protected-streaming-reconciliation",
		details: { protectedReconciliationOf: entryId },
	};
	assert.equal(admittedIntercomMessageId(reconciliation, { sessionManager: manager }), "msg-42");
	assert.equal(getEntriesSpy.mock.calls.length, 0, "does not copy or scan getEntries when getEntry exists");
	assert.equal(getEntrySpy.mock.calls.length, 1);

	const fallbackManager = { getEntries: () => manager.getEntries() } as unknown as SessionManager;
	assert.equal(admittedIntercomMessageId(reconciliation, { sessionManager: fallbackManager }), "msg-42");
	assert.equal(
		admittedIntercomMessageId(
			{
				role: "custom",
				customType: "atomic:protected-streaming-reconciliation",
				details: { protectedReconciliationOf: "missing-id" },
			},
			{ sessionManager: manager },
		),
		undefined,
	);
});

test("admittedIntercomMessageId preserves first-match lookup on damaged histories with duplicate entry ids", async () => {
	const directory = await mkdtemp(join(tmpdir(), "intercom-dup-entry-id-"));
	try {
		const path = join(directory, "damaged.jsonl");
		const header = {
			type: "session",
			version: 4,
			id: "dup-session",
			createdAt: "2026-12-06T00:00:00Z",
			cwd: "/project",
		};
		const first = shownCard("msg-first", "shared-id", null);
		const second = shownCard("msg-second", "shared-id", "shared-id");
		await writeFile(path, `${JSON.stringify(header)}\n${JSON.stringify(first)}\n${JSON.stringify(second)}\n`);

		const opened = await SessionManager.open(path, undefined, undefined, { history: "full" });
		assert.notEqual(opened.getHistoryWarning(), undefined, "duplicate entry ids trigger damaged-history warning");
		assert.equal(
			admittedIntercomMessageId(
				{
					role: "custom",
					customType: "atomic:protected-streaming-reconciliation",
					details: { protectedReconciliationOf: "shared-id" },
				},
				{ sessionManager: opened },
			),
			"msg-first",
			"damaged history resolves the first matching entry as getEntries().find did",
		);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
