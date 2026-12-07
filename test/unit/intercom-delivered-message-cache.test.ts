import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "vitest";
import {
	BROKER_COMMIT_FAILS_FOR_ENV,
	BROKER_RECORD_SYNC_DELAY_ENV,
	BROKER_RECORD_SYNC_FAILS_ENV,
} from "../../packages/intercom/broker/crash-points.js";
import {
	afterDurable,
	DELIVERED_MESSAGE_MAX_ENTRIES,
	DeliveredMessageCache,
	FORGET_BUSY_TIMEOUT_MS,
} from "../../packages/intercom/broker/delivered-message-cache.js";
import { buildMessageSendSignature, buildSendSignature } from "../../packages/intercom/broker/send-signature.js";

/** Runs `body` with `env` set, then puts each variable back as it was. */
async function withEnv(env: Record<string, string>, body: () => Promise<void>): Promise<void> {
	const previous = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
	Object.assign(process.env, env);
	try {
		await body();
	} finally {
		for (const [name, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
}

test("waiting for every outstanding write stays behind a batch still syncing when a later batch fails to commit", async () => {
	const dir = mkdtempSync(join(tmpdir(), "intercom-delivered-settled-"));
	const path = join(dir, "delivered.sqlite");
	try {
		await withEnv({ [BROKER_RECORD_SYNC_DELAY_ENV]: "1500", [BROKER_COMMIT_FAILS_FOR_ENV]: "later" }, async () => {
			const cache = new DeliveredMessageCache(undefined, undefined, path);
			try {
				// The earlier batch commits and waits for its slow sync, as a held send that has not gone out yet does.
				assert.equal(cache.reserve("earlier", "signature-earlier"), "recorded");
				let earlierSettled = false;
				const settle = () => {
					earlierSettled = true;
				};
				cache.durable()!.then(settle, settle);
				await new Promise((resolveTurn) => setImmediate(resolveTurn));
				// A later batch is open, and its commit will fail.
				assert.equal(cache.reserve("later", "signature-later"), "recorded");
				cache.durable()!.catch(() => undefined);
				const outstanding = cache.settled();
				assert.ok(outstanding, "writes are outstanding");
				await outstanding;
				assert.equal(earlierSettled, true, "the wait ended before the earlier batch's sync answered");
			} finally {
				cache.close();
			}
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a slow sync of a commit holds no timer of the thread that wrote it, and its records count as durable only once it ends", async () => {
	const dir = mkdtempSync(join(tmpdir(), "intercom-delivered-sync-"));
	const path = join(dir, "delivered.sqlite");
	try {
		await withEnv({ [BROKER_RECORD_SYNC_DELAY_ENV]: "1500" }, async () => {
			const cache = new DeliveredMessageCache(undefined, undefined, path);
			assert.equal(cache.reserve("slow", "signature-slow"), "recorded");
			const durable = cache.durable();
			assert.ok(durable !== undefined);
			let synced = false;
			void durable.then(() => {
				synced = true;
			});
			const started = performance.now();
			await new Promise((resolve) => setTimeout(resolve, 100));
			const lateMs = performance.now() - started - 100;
			assert.ok(lateMs < 500, `a 100 ms timer set as the batch committed fired ${Math.round(lateMs)} ms late`);
			assert.equal(synced, false, "the batch is not durable while its sync runs");
			assert.ok(
				cache.durable() !== undefined,
				"a wait asked for once the batch is committed but not yet synced still waits for the sync",
			);
			await durable;
			assert.equal(cache.durable(), undefined, "nothing is left to wait for once the sync ended");
			const outside = new DatabaseSync(path);
			assert.equal(
				Number(outside.prepare("SELECT count(*) AS n FROM delivered_messages").get()?.n),
				1,
				"another connection reads the record",
			);
			outside.close();
			cache.close();
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a failed sync rejects the wait of every write in it, and the cache then answers for nothing", async () => {
	const dir = mkdtempSync(join(tmpdir(), "intercom-delivered-sync-fails-"));
	try {
		await withEnv({ [BROKER_RECORD_SYNC_FAILS_ENV]: "1" }, async () => {
			const cache = new DeliveredMessageCache(undefined, undefined, join(dir, "delivered.sqlite"));
			assert.equal(cache.reserve("unsynced", "signature-unsynced"), "recorded");
			await assert.rejects(cache.durable() ?? Promise.resolve(), /disk I\/O error/);
			assert.equal(
				cache.lookup("unsynced", "signature-unsynced"),
				"invalid",
				"a record that may or may not be on the disk is never answered from",
			);
			assert.equal(cache.reserve("next", "signature-next"), "invalid", "and nothing new is reserved on it");
			cache.close();
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("closing the cache while syncs run flushes what it committed, and refuses every batch whose sync it had not confirmed", async () => {
	const dir = mkdtempSync(join(tmpdir(), "intercom-delivered-sync-close-"));
	const path = join(dir, "delivered.sqlite");
	try {
		await withEnv({ [BROKER_RECORD_SYNC_DELAY_ENV]: "5000" }, async () => {
			const cache = new DeliveredMessageCache(undefined, undefined, path);
			assert.equal(cache.reserve("closing", "signature-closing"), "recorded");
			const first = cache.durable();
			await new Promise((resolve) => setImmediate(resolve));
			assert.equal(cache.reserve("closing-too", "signature-closing-too"), "recorded");
			const second = cache.durable();
			await new Promise((resolve) => setImmediate(resolve));
			assert.notEqual(first, second, "two batches, each committed and waiting for its sync");
			const started = performance.now();
			cache.close();
			// The syncing thread may have failed with its answer not yet read: no batch is reported durable at close.
			await assert.rejects(first!, /closed before their sync was confirmed/);
			await assert.rejects(second!, /closed before their sync was confirmed/);
			assert.ok(
				performance.now() - started < 4_000,
				"close settled them at once, without waiting for the slow syncs",
			);
			const outside = new DatabaseSync(path);
			assert.equal(Number(outside.prepare("SELECT count(*) AS n FROM delivered_messages").get()?.n), 2);
			outside.close();
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// Windows refuses to move a file SQLite holds open, so only POSIX can lose the log from under its path.
test.skipIf(process.platform === "win32")(
	"a sync that finds no log where the cache's connection writes it fails, never reports the records durable",
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "intercom-delivered-sync-moved-"));
		const path = join(dir, "delivered.sqlite");
		try {
			await withEnv({ [BROKER_RECORD_SYNC_DELAY_ENV]: "500" }, async () => {
				const cache = new DeliveredMessageCache(undefined, undefined, path);
				assert.equal(cache.reserve("moved", "signature-moved"), "recorded");
				const durable = cache.durable() ?? Promise.resolve();
				await new Promise((resolve) => setImmediate(resolve));
				// The connection still writes the log it holds open; nothing is at the path the sync looks at.
				renameSync(`${path}-wal`, join(dir, "elsewhere-wal"));
				await assert.rejects(durable, /ENOENT|no such file/);
				renameSync(join(dir, "elsewhere-wal"), `${path}-wal`);
				cache.close();
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

// Windows refuses to replace a file SQLite holds open, so only POSIX can give the log's name to another file.
test.skipIf(process.platform === "win32")(
	"a first batch whose log takes another file's name before it commits is never reported durable",
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "intercom-delivered-sync-first-"));
		const path = join(dir, "delivered.sqlite");
		try {
			const cache = new DeliveredMessageCache(undefined, undefined, path);
			assert.equal(cache.reserve("first", "signature-first"), "recorded");
			const durable = cache.durable() ?? Promise.resolve();
			// Before the batch commits, an empty file takes the log's name; the connection keeps writing the log it holds.
			renameSync(`${path}-wal`, join(dir, "held-wal"));
			writeFileSync(`${path}-wal`, "");
			await assert.rejects(durable, /not the one the database writes/);
			rmSync(`${path}-wal`);
			renameSync(join(dir, "held-wal"), `${path}-wal`);
			cache.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

// Windows refuses to replace a file SQLite holds open, so only POSIX can give the log's name to another file.
test.skipIf(process.platform === "win32")(
	"a sync never takes a file that took the log's name for the log the cache's connection writes",
	async () => {
		const dir = mkdtempSync(join(tmpdir(), "intercom-delivered-sync-replaced-"));
		const path = join(dir, "delivered.sqlite");
		try {
			await withEnv({ [BROKER_RECORD_SYNC_DELAY_ENV]: "500" }, async () => {
				const cache = new DeliveredMessageCache(undefined, undefined, path);
				assert.equal(cache.reserve("first", "signature-first"), "recorded");
				await cache.durable();
				assert.equal(cache.reserve("second", "signature-second"), "recorded");
				const durable = cache.durable() ?? Promise.resolve();
				await new Promise((resolve) => setImmediate(resolve));
				// The connection keeps writing the log it holds open; an empty file now has its name.
				renameSync(`${path}-wal`, join(dir, "held-wal"));
				writeFileSync(`${path}-wal`, "");
				await assert.rejects(durable, /not the one the database writes/);
				rmSync(`${path}-wal`);
				renameSync(join(dir, "held-wal"), `${path}-wal`);
				cache.close();
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

test("a delete blocked by another writer fails within its short busy timeout, and later deletes still land (#5096)", async () => {
	const directory = mkdtempSync(join(tmpdir(), "intercom-forget-busy-"));
	const path = join(directory, "delivered.db");
	try {
		const cache = new DeliveredMessageCache(undefined, undefined, path);
		assert.equal(cache.reserve("held", "signature-held"), "recorded");
		await cache.durable();
		const other = new DatabaseSync(path);
		other.exec("BEGIN IMMEDIATE");
		const started = Date.now();
		assert.throws(() => cache.forget("held", "signature-held"), /database is locked/);
		const elapsed = Date.now() - started;
		assert.ok(elapsed < FORGET_BUSY_TIMEOUT_MS + 1_000, `a locked delete stalled the caller for ${elapsed} ms`);
		other.exec("ROLLBACK");
		other.close();

		cache.forget("held", "signature-held");
		assert.equal(cache.lookup("held", "signature-held"), "miss");
		cache.close();
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("other durable writes keep the full busy timeout, before and after a short-timeout delete (#5096)", async () => {
	const directory = mkdtempSync(join(tmpdir(), "intercom-forget-busy-restore-"));
	const path = join(directory, "delivered.db");
	const cache = new DeliveredMessageCache(undefined, undefined, path);
	const other = new DatabaseSync(path);
	try {
		const lockedWriteWaits = (messageId: string): number => {
			other.exec("BEGIN IMMEDIATE");
			const started = performance.now();
			try {
				assert.throws(() => cache.reserve(messageId, `signature-${messageId}`), /database is locked/);
				return performance.now() - started;
			} finally {
				other.exec("ROLLBACK");
			}
		};
		const minimumWaitMs = FORGET_BUSY_TIMEOUT_MS * 20;
		assert.ok(lockedWriteWaits("before") >= minimumWaitMs, "a write waits out the full busy timeout");
		assert.equal(cache.reserve("held", "signature-held"), "recorded");
		await cache.durable();
		other.exec("BEGIN IMMEDIATE");
		assert.throws(() => cache.forget("held", "signature-held"), /database is locked/);
		other.exec("ROLLBACK");
		assert.ok(lockedWriteWaits("after") >= minimumWaitMs, "the delete's short timeout does not stick");
	} finally {
		cache.close();
		other.close();
		rmSync(directory, { recursive: true, force: true });
	}
}, 30_000);

test("the writes of one turn become durable together, once their commit runs, and not before", async () => {
	const dir = mkdtempSync(join(tmpdir(), "intercom-delivered-group-"));
	const path = join(dir, "delivered.sqlite");
	try {
		const cache = new DeliveredMessageCache(undefined, undefined, path);
		assert.equal(cache.durable(), undefined, "nothing waits to be committed before a write");
		assert.equal(cache.reserve("one", "signature-one"), "recorded");
		assert.equal(cache.reserve("two", "signature-two"), "recorded");
		assert.equal(cache.accept("one", "signature-one"), "accepted");
		const durable = cache.durable();
		assert.ok(durable !== undefined, "the writes wait for one commit");
		assert.equal(
			cache.lookup("two", "signature-two"),
			"uncertain",
			"the cache reads its own writes before they commit",
		);
		const outside = new DatabaseSync(path);
		const count = () => Number(outside.prepare("SELECT count(*) AS n FROM delivered_messages").get()?.n);
		assert.equal(count(), 0, "another connection sees none of them yet");
		await durable;
		assert.equal(cache.durable(), undefined);
		assert.equal(count(), 2, "both records are durable after the one commit");
		assert.equal(
			outside.prepare("SELECT state FROM delivered_messages WHERE message_id = 'one'").get()?.state,
			"accepted",
		);
		outside.close();
		cache.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a batch whose commit fails keeps none of its writes, rejects those waiting on it, and leaves the next batch working", async () => {
	const dir = mkdtempSync(join(tmpdir(), "intercom-delivered-commit-fails-"));
	const path = join(dir, "delivered.sqlite");
	const previous = process.env[BROKER_COMMIT_FAILS_FOR_ENV];
	process.env[BROKER_COMMIT_FAILS_FOR_ENV] = "lost";
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => unhandled.push(reason);
	process.on("unhandledRejection", onUnhandled);
	try {
		const cache = new DeliveredMessageCache(undefined, undefined, path);
		// A batch nobody waits for fails quietly: its writes are gone, and nothing is left unhandled.
		assert.equal(cache.reserve("lost", "signature-lost"), "recorded");
		assert.equal(cache.reserve("beside-lost", "signature-beside"), "recorded");
		await new Promise((resolveTurn) => setImmediate(resolveTurn));
		await new Promise((resolveTurn) => setImmediate(resolveTurn));
		assert.equal(cache.lookup("lost", "signature-lost"), "miss", "the failed batch is rolled back");
		assert.equal(cache.lookup("beside-lost", "signature-beside"), "miss", "with every write in it");
		assert.deepEqual(unhandled, []);
		// The next batch commits, and one waiting on it hears that it did.
		assert.equal(cache.reserve("next", "signature-next"), "recorded");
		await cache.durable();
		const outside = new DatabaseSync(path);
		assert.deepEqual(
			outside
				.prepare("SELECT message_id AS id FROM delivered_messages ORDER BY message_id")
				.all()
				.map((row) => row.id),
			["next"],
		);
		outside.close();
		cache.close();
	} finally {
		process.off("unhandledRejection", onUnhandled);
		if (previous === undefined) delete process.env[BROKER_COMMIT_FAILS_FOR_ENV];
		else process.env[BROKER_COMMIT_FAILS_FOR_ENV] = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a batch whose commit fails rejects the wait of every write in it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "intercom-delivered-commit-rejects-"));
	const previous = process.env[BROKER_COMMIT_FAILS_FOR_ENV];
	process.env[BROKER_COMMIT_FAILS_FOR_ENV] = "awaited";
	try {
		const cache = new DeliveredMessageCache(undefined, undefined, join(dir, "delivered.sqlite"));
		assert.equal(cache.reserve("awaited", "signature-awaited"), "recorded");
		await assert.rejects(cache.durable() ?? Promise.resolve(), /disk I\/O error/);
		assert.equal(cache.lookup("awaited", "signature-awaited"), "miss");
		cache.close();
	} finally {
		if (previous === undefined) delete process.env[BROKER_COMMIT_FAILS_FOR_ENV];
		else process.env[BROKER_COMMIT_FAILS_FOR_ENV] = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("after a failed commit, a writer's answer taken with its write still reports the failure, and a committed record is still answered from", async () => {
	const dir = mkdtempSync(join(tmpdir(), "intercom-delivered-late-ask-"));
	const previous = process.env[BROKER_COMMIT_FAILS_FOR_ENV];
	process.env[BROKER_COMMIT_FAILS_FOR_ENV] = "rolled-back";
	try {
		const cache = new DeliveredMessageCache(undefined, undefined, join(dir, "delivered.sqlite"));
		assert.equal(cache.record("kept", "signature-kept"), "recorded");
		await cache.durable();

		assert.equal(cache.reserve("rolled-back", "signature-rolled-back"), "recorded");
		const takenWithWrite = cache.durable();
		await new Promise((resolveTurn) => setImmediate(resolveTurn));
		await new Promise((resolveTurn) => setImmediate(resolveTurn));
		await assert.rejects(
			takenWithWrite ?? Promise.resolve(),
			/disk I\/O error/,
			"the answer a writer took with its write reports the failure, however late it is awaited",
		);
		assert.equal(cache.lookup("rolled-back", "signature-rolled-back"), "miss", "the failed batch was rolled back");

		assert.equal(cache.lookup("kept", "signature-kept"), "match");
		assert.equal(cache.durable(), undefined, "every record a lookup can find is committed");
		const answer = await new Promise<string>((settle) =>
			afterDurable(
				cache,
				() => settle("delivered"),
				() => settle("not confirmed"),
			),
		);
		assert.equal(answer, "delivered", "a committed record is answered from, whatever another batch did");
		cache.close();
	} finally {
		if (previous === undefined) delete process.env[BROKER_COMMIT_FAILS_FOR_ENV];
		else process.env[BROKER_COMMIT_FAILS_FOR_ENV] = previous;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an answered question is durable only once its commit runs, and an answer sent after the records are durable waits for it", async () => {
	const dir = mkdtempSync(join(tmpdir(), "intercom-delivered-answered-"));
	const path = join(dir, "delivered.sqlite");
	try {
		const cache = new DeliveredMessageCache(undefined, undefined, path);
		const route = { targetSessionId: "recipient", senderGroupIdentity: "group:default" };
		assert.equal(cache.reserveQuestion("question", "signature-question", route), "recorded");
		assert.equal(cache.accept("question", "signature-question"), "accepted");
		await cache.durable();
		const outside = new DatabaseSync(path);
		const answered = () =>
			Number(
				outside.prepare("SELECT question_answered AS a FROM delivered_messages WHERE message_id = 'question'").get()
					?.a,
			);
		cache.settleQuestion("question");
		assert.equal(cache.isQuestionAnswered("question"), true, "the cache reads its own write");
		assert.equal(answered(), 0, "the answered flag is not durable before the commit");
		let acknowledged = false;
		afterDurable(
			cache,
			() => {
				acknowledged = true;
			},
			() => assert.fail("the commit failed"),
		);
		assert.equal(acknowledged, false, "the answer waits for the commit");
		await cache.durable();
		assert.equal(acknowledged, true);
		assert.equal(answered(), 1);
		outside.close();
		cache.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("successful message ids fail closed at capacity without evicting live acceptance proof", () => {
	const cache = new DeliveredMessageCache(100, 2);
	assert.equal(cache.record("one", "signature-one", 0), "recorded");
	assert.equal(cache.record("two", "signature-two", 1), "recorded");
	assert.equal(cache.lookup("one", "signature-one", 2), "match");
	assert.equal(cache.lookup("one", "different", 2), "conflict");
	assert.equal(cache.record("three", "signature-three", 3), "capacity");
	assert.equal(cache.lookup("one", "signature-one", 3), "match", "oldest live proof is retained at pressure");
	assert.equal(cache.lookup("three", "signature-three", 3), "miss");
	assert.equal(cache.record("three", "signature-three", 102), "recorded", "expired proof frees capacity");
	assert.equal(cache.lookup("one", "signature-one", 102), "miss");
	assert.equal(cache.lookup("three", "signature-three", 102), "match");
});

test("accepted record content has an independent byte bound and fails closed at pressure", () => {
	const cache = new DeliveredMessageCache(100, 10, undefined, 20);
	assert.equal(cache.record("one", "1234567890", 0), "recorded");
	assert.equal(cache.record("two", "1234567890", 1), "capacity");
	assert.equal(cache.lookup("one", "1234567890", 1), "match");
	assert.equal(cache.record("oversized", "x".repeat(21), 1), "capacity");
});

test("the former 10,000-entry boundary cannot evict a still-live accepted identity", () => {
	const cache = new DeliveredMessageCache();
	assert.equal(cache.record("retained", "retained-signature", 0), "recorded");
	for (let index = 1; index < DELIVERED_MESSAGE_MAX_ENTRIES; index += 1) {
		assert.equal(cache.record(`unrelated-${index}`, `signature-${index}`, index), "recorded");
	}
	assert.equal(cache.record("pressure", "pressure-signature", DELIVERED_MESSAGE_MAX_ENTRIES), "capacity");
	assert.equal(
		cache.lookup("retained", "retained-signature", DELIVERED_MESSAGE_MAX_ENTRIES),
		"match",
		"capacity pressure must preserve the oldest live retry authority",
	);
});

test("question route metadata is available only to the exact delivered identity and sender groups", () => {
	const cache = new DeliveredMessageCache(100, 2);
	cache.recordQuestion(
		"question",
		"accepted-signature",
		{ targetSessionId: "accepted-target", senderGroupIdentity: "accepted-groups" },
		0,
	);

	assert.equal(cache.lookupQuestionTarget("question", "accepted-signature", "accepted-groups", 1), "accepted-target");
	assert.equal(cache.lookupQuestionTarget("other-id", "accepted-signature", "accepted-groups", 1), undefined);
	assert.equal(cache.lookupQuestionTarget("question", "changed-signature", "accepted-groups", 1), undefined);
	assert.equal(cache.lookupQuestionTarget("question", "accepted-signature", "changed-groups", 1), undefined);
	cache.record("ordinary-send", "ordinary-signature", 2);
	assert.equal(cache.lookupQuestionTarget("ordinary-send", "ordinary-signature", "accepted-groups", 2), undefined);
	assert.equal(cache.lookupQuestionTarget("question", "accepted-signature", "accepted-groups", 101), undefined);
});

test("accepted delivery and question metadata survive cache process replacement", () => {
	const dir = mkdtempSync(join(tmpdir(), "intercom-delivered-cache-"));
	const path = join(dir, "accepted.sqlite");
	try {
		const first = new DeliveredMessageCache(100, 3, path);
		assert.equal(first.record("send", "send-signature", 10, "recipient-return"), "recorded");
		assert.equal(
			first.recordQuestion(
				"ask",
				"ask-signature",
				{ targetSessionId: "old-target", senderGroupIdentity: "sender-groups" },
				11,
				"recipient-return",
			),
			"recorded",
		);
		first.close();

		const replacement = new DeliveredMessageCache(100, 3, path);
		assert.equal(replacement.lookupForTarget("send", "send-signature", "recipient-return", 12), "match");
		assert.equal(replacement.lookupQuestionTarget("ask", "ask-signature", "sender-groups", 12), "old-target");
		assert.equal(replacement.lookupForTarget("send", "send-signature", "different-recipient", 12), "conflict");
		replacement.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("answered question state survives process replacement (#3666)", () => {
	const dir = mkdtempSync(join(tmpdir(), "intercom-answered-cache-"));
	const path = join(dir, "accepted.sqlite");
	const route = { targetSessionId: "target", senderGroupIdentity: "groups" };
	try {
		const first = new DeliveredMessageCache(100, 3, path);
		assert.equal(first.recordQuestion("ask", "signature", route, 10), "recorded");
		assert.equal(first.isQuestionAnswered("ask"), false);
		first.settleQuestion("ask");
		assert.equal(first.isQuestionAnswered("ask"), true);
		assert.equal(first.recordQuestion("ask", "signature", route, 11), "match");
		first.close();
		const replacement = new DeliveredMessageCache(100, 3, path);
		assert.equal(replacement.lookupQuestionTarget("ask", "signature", "groups", 12), "target");
		assert.equal(replacement.isQuestionAnswered("ask"), true);
		assert.equal(replacement.lookup("ask", "signature", 111), "miss");
		assert.equal(replacement.isQuestionAnswered("ask"), false);
		replacement.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a delivered-message cache with an older table layout is discarded and recreated (#3666)", () => {
	const dir = mkdtempSync(join(tmpdir(), "intercom-answered-cache-layout-"));
	const path = join(dir, "accepted.sqlite");
	const route = { targetSessionId: "target", senderGroupIdentity: "groups" };
	try {
		const first = new DeliveredMessageCache(100, 3, path);
		assert.equal(first.recordQuestion("ask", "signature", route, 10), "recorded");
		first.close();
		const older = new DatabaseSync(path);
		older.exec("ALTER TABLE delivered_messages DROP COLUMN question_answered");
		older.close();
		const reopened = new DeliveredMessageCache(100, 3, path);
		assert.equal(reopened.lookupQuestionTarget("ask", "signature", "groups", 11), undefined);
		assert.equal(reopened.isQuestionAnswered("ask"), false);
		assert.equal(reopened.recordQuestion("ask", "signature", route, 12), "recorded");
		reopened.settleQuestion("ask");
		assert.equal(reopened.isQuestionAnswered("ask"), true);
		reopened.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a crash between durable reservation and proven forwarding stays uncertain and fails closed", () => {
	const dir = mkdtempSync(join(tmpdir(), "intercom-delivered-uncertain-"));
	const path = join(dir, "accepted.sqlite");
	try {
		const first = new DeliveredMessageCache(100, 3, path);
		assert.equal(
			first.reserveQuestion(
				"send",
				"signature",
				{ targetSessionId: "recipient-session", senderGroupIdentity: "sender-groups" },
				10,
				"recipient",
			),
			"recorded",
		);
		assert.equal(first.lookupQuestionTarget("send", "signature", "sender-groups", 10), undefined);
		first.close();
		const replacement = new DeliveredMessageCache(100, 3, path);
		assert.equal(replacement.lookupForTarget("send", "signature", "recipient", 11), "uncertain");
		assert.equal(replacement.accept("send", "signature", "recipient"), "accepted");
		assert.equal(replacement.lookupQuestionTarget("send", "signature", "sender-groups", 11), "recipient-session");
		assert.equal(replacement.lookupForTarget("send", "signature", "recipient", 11), "match");
		replacement.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("concurrent durable authorities serialize acceptance without losing records", async () => {
	const dir = mkdtempSync(join(tmpdir(), "intercom-delivered-concurrent-"));
	const path = join(dir, "accepted.sqlite");
	try {
		const first = new DeliveredMessageCache(100, 3, path);
		const second = new DeliveredMessageCache(100, 3, path);
		assert.equal(first.record("one", "signature-one", 1), "recorded");
		await first.durable();
		assert.equal(second.record("two", "signature-two", 2), "recorded");
		await second.durable();
		assert.equal(first.lookup("two", "signature-two", 3), "match");
		assert.equal(second.lookup("one", "signature-one", 3), "match");
		first.close();
		second.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("durable byte accounting charges fixed digest authority rather than plaintext length", () => {
	const dir = mkdtempSync(join(tmpdir(), "intercom-delivered-digest-bytes-"));
	const path = join(dir, "accepted.sqlite");
	try {
		const cache = new DeliveredMessageCache(100, 3, path, 70);
		assert.equal(cache.record("one", "x".repeat(1_000_000), 1), "recorded");
		assert.equal(cache.record("second", "small", 2), "capacity");
		assert.equal(cache.lookup("one", "x".repeat(1_000_000), 2), "match");
		cache.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("durable entry and byte pressure preserve existing authority and refuse new acceptance", () => {
	const dir = mkdtempSync(join(tmpdir(), "intercom-delivered-pressure-"));
	const path = join(dir, "accepted.sqlite");
	try {
		const entryBound = new DeliveredMessageCache(100, 1, path);
		assert.equal(entryBound.record("retained", "signature", 1), "recorded");
		assert.equal(entryBound.record("entry-pressure", "other", 2), "capacity");
		entryBound.close();

		const byteBound = new DeliveredMessageCache(100, 10, path, 20);
		assert.equal(byteBound.record("byte-pressure", "0123456789", 2), "capacity");
		assert.equal(byteBound.lookup("retained", "signature", 2), "match");
		byteBound.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("malformed durable rows cannot authorize dedupe or question-route rebinding", () => {
	const dir = mkdtempSync(join(tmpdir(), "intercom-delivered-malformed-"));
	const path = join(dir, "accepted.sqlite");
	try {
		const initialized = new DeliveredMessageCache(100, 3, path);
		initialized.close();
		const database = new DatabaseSync(path);
		database.exec(`
			INSERT INTO delivered_messages (
				message_id, state, signature, delivered_at, target_identity,
				question_target_session_id, question_sender_group_identity
			) VALUES ('malformed', 'accepted', 'not-a-fixed-digest', 1, NULL, 'target', NULL);
		`);
		database.close();
		const cache = new DeliveredMessageCache(100, 3, path);
		assert.equal(cache.lookup("malformed", "any signature", 2), "invalid");
		assert.equal(cache.record("malformed", "any signature", 2), "invalid");
		assert.equal(cache.lookupQuestionTarget("malformed", "any signature", "groups", 2), undefined);
		cache.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("missing or malformed authority pairs fail closed without recreating lost state", () => {
	for (const state of ["database-only", "key-only", "malformed-key"] as const) {
		const dir = mkdtempSync(join(tmpdir(), `intercom-delivered-${state}-`));
		const path = join(dir, "accepted.sqlite");
		const keyPath = join(dir, "accepted.key");
		try {
			if (state !== "key-only") writeFileSync(path, "");
			if (state !== "database-only") writeFileSync(keyPath, state === "malformed-key" ? "short" : Buffer.alloc(32));
			const cache = new DeliveredMessageCache(100, 3, path);
			assert.equal(cache.lookup("unknown", "signature", 1), "invalid");
			assert.equal(cache.record("new", "signature", 1), "invalid");
			assert.equal(existsSync(path), state !== "key-only", "a missing database is never silently recreated");
			assert.equal(existsSync(keyPath), state !== "database-only", "a missing key is never silently recreated");
			cache.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

// A dangling link makes creating the database fail after the key is written, as a start stopped there would; Windows
// needs privileges to create links.
describe.skipIf(process.platform === "win32")("a first start stopped while it creates the authority pair", () => {
	test("does not keep later brokers from keeping delivered messages", () => {
		const dir = mkdtempSync(join(tmpdir(), "intercom-delivered-interrupted-"));
		const path = join(dir, "accepted.sqlite");
		const keyPath = join(dir, "accepted.key");
		try {
			symlinkSync(join(dir, "missing", "target"), path);
			const interrupted = new DeliveredMessageCache(100, 3, path);
			assert.equal(interrupted.record("first", "signature", 1), "invalid");
			interrupted.close();
			assert.equal(existsSync(keyPath), true, "the key was written before the start stopped");
			rmSync(path);

			const next = new DeliveredMessageCache(100, 3, path);
			assert.equal(next.record("new", "signature", 1), "recorded");
			assert.equal(next.lookup("new", "signature", 2), "match");
			next.close();
			const reopened = new DeliveredMessageCache(100, 3, path);
			assert.equal(reopened.lookup("new", "signature", 3), "match");
			reopened.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

test("corrupt durable acceptance storage fails closed instead of starting empty", () => {
	const dir = mkdtempSync(join(tmpdir(), "intercom-delivered-corrupt-"));
	const path = join(dir, "accepted.sqlite");
	try {
		writeFileSync(path, "truncated-not-a-database");
		writeFileSync(join(dir, "accepted.key"), Buffer.alloc(32));
		const cache = new DeliveredMessageCache(100, 3, path);
		assert.equal(cache.lookup("unknown", "signature", 1), "invalid");
		assert.equal(cache.record("new", "signature", 1), "invalid");
		assert.equal(cache.lookupQuestionTarget("unknown", "signature", "groups", 1), undefined);
		cache.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("durable storage prunes stale records and reopens their bounded capacity", () => {
	const dir = mkdtempSync(join(tmpdir(), "intercom-delivered-stale-"));
	const path = join(dir, "accepted.sqlite");
	try {
		const first = new DeliveredMessageCache(100, 1, path);
		assert.equal(first.record("stale", "old", 0), "recorded");
		first.close();
		const replacement = new DeliveredMessageCache(100, 1, path);
		assert.equal(replacement.record("fresh", "new", 101), "recorded");
		assert.equal(replacement.lookup("stale", "old", 101), "miss");
		replacement.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("durable authority stores only a keyed fixed digest and owner-only artifacts", async () => {
	const dir = mkdtempSync(join(tmpdir(), "intercom-delivered-private-"));
	const intercomDir = join(dir, "intercom");
	const path = join(intercomDir, "delivered-messages.sqlite");
	const keyPath = join(intercomDir, "delivered-messages.key");
	const signature = buildSendSignature("recipient", {
		text: "TOP-SECRET",
		attachments: [{ type: "context", name: "credentials", content: "API_KEY=secret" }],
	});
	try {
		const cache = new DeliveredMessageCache(100, 3, path);
		assert.equal(cache.record("sensitive", signature, 1, "recipient-return"), "recorded");
		await cache.durable();
		const database = new DatabaseSync(path);
		const row = database.prepare("SELECT signature FROM delivered_messages WHERE message_id = 'sensitive'").get();
		assert.match(String(row?.signature), /^[a-f0-9]{64}$/);
		database.close();
		for (const artifact of [path, `${path}-wal`, `${path}-shm`, keyPath]) {
			if (!existsSync(artifact)) continue;
			const bytes = readFileSync(artifact);
			assert.equal(bytes.includes("TOP-SECRET"), false, `${artifact} must not persist message text`);
			assert.equal(bytes.includes("API_KEY=secret"), false, `${artifact} must not persist attachment content`);
			if (process.platform !== "win32") assert.equal(statSync(artifact).mode & 0o777, 0o600);
		}
		assert.equal(existsSync(keyPath), true);
		if (process.platform !== "win32") assert.equal(statSync(intercomDir).mode & 0o777, 0o700);
		cache.close();
		if (process.platform !== "win32") {
			chmodSync(intercomDir, 0o755);
			chmodSync(path, 0o644);
			chmodSync(keyPath, 0o644);
		}

		const replacement = new DeliveredMessageCache(100, 3, path);
		assert.equal(replacement.lookupForTarget("sensitive", signature, "recipient-return", 2), "match");
		assert.equal(replacement.lookupForTarget("sensitive", `${signature}changed`, "recipient-return", 2), "conflict");
		if (process.platform !== "win32") {
			assert.equal(statSync(intercomDir).mode & 0o777, 0o700);
			assert.equal(statSync(path).mode & 0o777, 0o600);
			assert.equal(statSync(keyPath).mode & 0o777, 0o600);
		}
		replacement.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("logical send signatures normalize options and ignore transport metadata", () => {
	const options = {
		text: "done",
		attachments: [{ type: "snippet" as const, name: "proof", content: "ok", language: "text" }],
		replyTo: "parent-message",
		expectsReply: false,
	};
	const signature = buildSendSignature("parent", options);
	assert.equal(
		buildMessageSendSignature("parent", {
			id: "attempt-a",
			timestamp: 1,
			replyTo: options.replyTo,
			expectsReply: options.expectsReply,
			content: { text: options.text, attachments: options.attachments },
		}),
		signature,
	);
	assert.equal(
		buildMessageSendSignature("parent", {
			id: "attempt-b",
			timestamp: 999,
			replyTo: options.replyTo,
			expectsReply: options.expectsReply,
			content: { text: options.text, attachments: options.attachments },
		}),
		signature,
		"id and timestamp must not affect logical identity",
	);
	const sourcedMessage = {
		id: "attempt-c",
		timestamp: 1,
		replyTo: options.replyTo,
		expectsReply: options.expectsReply,
		source: { subagentRunId: "source-run", subagentAgent: "reviewer", subagentIndex: 1 },
		content: { text: options.text, attachments: options.attachments },
	};
	const ownedSignature = buildMessageSendSignature("parent", sourcedMessage, "sender-session");
	assert.equal(
		buildMessageSendSignature("parent", { ...sourcedMessage, timestamp: 999 }, "sender-session"),
		ownedSignature,
		"transport timestamp does not change broker-owned identity",
	);
	assert.notEqual(buildMessageSendSignature("parent", sourcedMessage, "other-sender"), ownedSignature);
	assert.notEqual(
		buildMessageSendSignature(
			"parent",
			{ ...sourcedMessage, source: { ...sourcedMessage.source, subagentRunId: "other-source" } },
			"sender-session",
		),
		ownedSignature,
	);
	assert.notEqual(buildSendSignature("other", options), signature);
	assert.notEqual(buildSendSignature("parent", { ...options, text: "changed" }), signature);
	assert.notEqual(buildSendSignature("parent", { ...options, replyTo: "other" }), signature);
	assert.equal(
		buildSendSignature("parent", { text: "done" }),
		buildSendSignature("parent", {
			text: "done",
			attachments: [],
			expectsReply: false,
		}),
		"empty optional collections and false flags normalize to their wire semantics",
	);
	assert.notEqual(buildSendSignature("parent", { ...options, expectsReply: true }), signature);
});
