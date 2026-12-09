import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { openNodeSqliteDatabase } from "@bastani/atomic/storage";
import { afterEach, test, vi } from "vitest";
import { takeExclusiveSqliteOpenLock } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { holdDirectory } from "../../packages/intercom/broker/directory-hold.js";
import { openIntercomBrokerState } from "../../packages/intercom/broker/open-broker-state.js";
import {
	ENDED_QUEUE_LOCK_WAIT_MS,
	type EndedChildQueueStore,
	type EndedQueueEntry,
	openLocalEndedChildQueueStore,
	openSqlEndedChildQueueStore,
} from "../../packages/intercom/broker/sql-ended-child-queue-store.js";
import { makeTempDirectory, removeTempDirectory, sleep } from "../helpers/runtime.js";

/**
 * #5999 durable wake queue: the store that keeps messages for subagents that ended across broker restarts, opened the
 * way a broker opens it: the local file, or a shared database under a prefix.
 */

const directories: string[] = [];
const opened: EndedChildQueueStore[] = [];
afterEach(async () => {
	for (const store of opened.splice(0)) await store.close().catch(() => {});
	for (const directory of directories.splice(0)) removeTempDirectory(directory);
});

function directory(): string {
	const made = makeTempDirectory("ended-child-queue-store-");
	directories.push(made);
	return made;
}

async function open(path: string, holder: string, retire = false): Promise<EndedChildQueueStore> {
	const store = await openLocalEndedChildQueueStore(path, holder, retire);
	opened.push(store);
	return store;
}

function entry(messageId: string, child = "subagent-worker-1", text = "hello"): EndedQueueEntry {
	return {
		messageId,
		ownerSessionId: "owner-1",
		ownerHost: "owner-host",
		childKey: child,
		child: {
			childName: child,
			group: "default",
			aliases: [],
			childId: "run:0",
			outcome: "completed",
			messages: "wake",
		},
		sender: { info: { id: "sender-1", name: "sender" }, registrationReturnAddress: "sender-host" },
		request: {
			type: "send",
			to: child,
			wakeEndedRecipient: true,
			message: { id: messageId, timestamp: 1, content: { text } },
		},
		bytes: text.length,
		queuedAt: 1_000,
	};
}

test("messages a broker kept come back to the next one, in the order they were queued, with their wake and wake bounds", async () => {
	const path = join(directory(), "ended-child-queue.sqlite");
	const first = await open(path, "broker-1");
	// Written out of id order: the order they were queued in is what comes back.
	for (const id of ["m3", "m1", "m2"]) assert.equal(await first.add(entry(id)), "added");
	await first.setWake(
		{ ownerSessionId: "owner-1", ownerHost: "owner-host", childKey: "subagent-worker-1" },
		{
			id: "wake-1",
			depth: 2,
			acceptedAt: 5_000,
		},
	);
	// A departure key holds a NUL; it is kept all the same.
	const wokenAt = Date.now();
	await first.recordBudget({ childKey: "owner-1\0subagent-worker-1", kind: "wake", at: wokenAt, depth: 2 });
	const id = first.id;
	await first.close();

	const next = await open(path, "broker-2");
	assert.equal(next.id, id, "the same store, the same identity");
	const { rows, budget } = await next.load();
	assert.deepEqual(
		rows.map((row) => [row.messageId, row.request.message, row.wake]),
		[
			["m3", { id: "m3", timestamp: 1, content: { text: "hello" } }, { id: "wake-1", depth: 2, acceptedAt: 5_000 }],
			["m1", { id: "m1", timestamp: 1, content: { text: "hello" } }, { id: "wake-1", depth: 2, acceptedAt: 5_000 }],
			["m2", { id: "m2", timestamp: 1, content: { text: "hello" } }, { id: "wake-1", depth: 2, acceptedAt: 5_000 }],
		],
	);
	assert.deepEqual(budget, [{ childKey: "owner-1\0subagent-worker-1", kind: "wake", at: wokenAt, depth: 2 }]);
});

test("a store whose caller's directory was removed while its code loaded creates neither the directory nor its file", async () => {
	const intercom = join(directory(), "intercom");
	const path = join(intercom, "ended-child-queue.sqlite");

	await assert.rejects(
		openLocalEndedChildQueueStore(
			path,
			"broker-a",
			false,
			{},
			{ path: intercom, identity: "missing", held: () => false },
		),
		/was removed/,
	);
	assert.equal(existsSync(intercom), false);
});

test("a store whose directory is removed right after directoryHeld answers true neither opens nor recreates it", async () => {
	const agentDir = join(directory(), "agent");
	const intercom = join(agentDir, "intercom");
	mkdirSync(intercom, { recursive: true, mode: 0o700 });
	const path = join(intercom, "ended-child-queue.sqlite");
	const hold = holdDirectory(intercom);
	assert.ok(hold);
	try {
		let removed = false;
		const held = () => {
			const ok = hold.held();
			if (!removed) {
				removed = true;
				rmSync(agentDir, { recursive: true, force: true });
			}
			return ok;
		};
		await assert.rejects(
			openLocalEndedChildQueueStore(path, "broker-b", false, {}, { path: hold.path, identity: hold.identity, held }),
			/was removed/,
		);
		assert.equal(existsSync(intercom), false, "the removed Intercom directory must not be created again");
		assert.equal(existsSync(agentDir), false, "the removed agent directory must not be created again");
	} finally {
		hold.release();
	}
});

test.skipIf(process.platform === "win32")(
	"a store whose directory is removed while waiting on the open lock neither opens nor recreates it",
	async () => {
		const agentDir = join(directory(), "agent");
		const intercom = join(agentDir, "intercom");
		mkdirSync(intercom, { recursive: true, mode: 0o700 });
		const path = join(intercom, "ended-child-queue.sqlite");
		const hold = holdDirectory(intercom);
		assert.ok(hold);
		let exclusive: Awaited<ReturnType<typeof takeExclusiveSqliteOpenLock>>;
		try {
			const first = await openLocalEndedChildQueueStore(path, "broker-a", false, {}, hold);
			await first.close();
			exclusive = await takeExclusiveSqliteOpenLock(path);
			assert.ok(exclusive, "the exclusive open lock is taken");
			const opening = openLocalEndedChildQueueStore(path, "broker-b", false, {}, hold).then(
				async (store) => {
					await store.close().catch(() => {});
					return undefined;
				},
				(error: unknown) => error,
			);
			await sleep(200);
			rmSync(agentDir, { recursive: true, force: true });
			assert.equal(existsSync(intercom), false);
			await exclusive.release();
			exclusive = undefined;
			const failure = await opening;
			assert.ok(failure instanceof Error, "expected openLocalEndedChildQueueStore to reject");
			assert.match(failure.message, /was removed/);
			assert.equal(existsSync(intercom), false, "the removed Intercom directory must not be created again");
			assert.equal(existsSync(agentDir), false, "the removed agent directory must not be created again");
		} finally {
			if (exclusive) await exclusive.release().catch(() => {});
			hold.release();
		}
	},
);

test.skipIf(process.platform === "win32")(
	"a store whose directory is removed and replaced while waiting on the open lock writes nothing into the new one",
	async () => {
		const agentDir = join(directory(), "agent");
		const intercom = join(agentDir, "intercom");
		mkdirSync(intercom, { recursive: true, mode: 0o700 });
		const path = join(intercom, "ended-child-queue.sqlite");
		const hold = holdDirectory(intercom);
		assert.ok(hold);
		let exclusive: Awaited<ReturnType<typeof takeExclusiveSqliteOpenLock>>;
		try {
			const first = await openLocalEndedChildQueueStore(path, "broker-a", false, {}, hold);
			await first.close();
			exclusive = await takeExclusiveSqliteOpenLock(path);
			assert.ok(exclusive, "the exclusive open lock is taken");
			const opening = openLocalEndedChildQueueStore(path, "broker-b", false, {}, hold).then(
				async (store) => {
					await store.close().catch(() => {});
					return undefined;
				},
				(error: unknown) => error,
			);
			await sleep(200);
			rmSync(agentDir, { recursive: true, force: true });
			mkdirSync(intercom, { recursive: true, mode: 0o700 });
			await exclusive.release();
			exclusive = undefined;
			const failure = await opening;
			assert.ok(failure instanceof Error, "expected openLocalEndedChildQueueStore to reject");
			assert.match(failure.message, /was removed/);
			assert.deepEqual(readdirSync(intercom), [], "no files or side directories leaked into replacement directory");
		} finally {
			if (exclusive) await exclusive.release().catch(() => {});
			hold.release();
		}
	},
);

test.skipIf(process.platform === "win32")(
	"a store whose directory is replaced right after an open-lock hold check writes nothing into the new one",
	async () => {
		for (let round = 0; round < 3; round++) {
			for (let triggerCall = 1; triggerCall <= 6; triggerCall++) {
				const parent = directory();
				const agentDir = join(parent, `agent-lock-${round}-${triggerCall}`);
				const movedDir = join(parent, `agent-lock-gone-${round}-${triggerCall}`);
				const replacementDir = join(parent, `agent-lock-next-${round}-${triggerCall}`);
				const intercom = join(agentDir, "intercom");
				mkdirSync(intercom, { recursive: true, mode: 0o700 });
				mkdirSync(join(replacementDir, "intercom"), { recursive: true, mode: 0o700 });
				const path = join(intercom, "ended-child-queue.sqlite");
				const hold = holdDirectory(intercom);
				assert.ok(hold);
				let exclusive: Awaited<ReturnType<typeof takeExclusiveSqliteOpenLock>>;
				try {
					const first = await openLocalEndedChildQueueStore(path, "broker-a", false, {}, hold);
					await first.close();
					exclusive = await takeExclusiveSqliteOpenLock(path);
					assert.ok(exclusive, "the exclusive open lock is taken");
					let calls = 0;
					let replaced = false;
					const held = () => {
						const ok = hold.held();
						calls += 1;
						if (calls === triggerCall && !replaced) {
							replaced = true;
							// Replace synchronously after the main-thread check passes, before the worker request runs.
							renameSync(agentDir, movedDir);
							renameSync(replacementDir, agentDir);
						}
						return ok;
					};
					const guard = { path: hold.path, identity: hold.identity, held };
					const failure = await openLocalEndedChildQueueStore(path, "broker-b", false, {}, guard).then(
						async (store) => {
							await store.close().catch(() => {});
							return undefined;
						},
						(error: unknown) => error,
					);
					assert.ok(replaced, `round ${round} triggerCall ${triggerCall} reached directoryHeld`);
					assert.ok(
						failure instanceof Error,
						`round ${round} triggerCall ${triggerCall}: expected open to reject`,
					);
					assert.match(failure.message, /was removed/);
					assert.deepEqual(
						readdirSync(intercom),
						[],
						`round ${round} triggerCall ${triggerCall}: no files or side directories leaked into replacement directory`,
					);
				} finally {
					if (exclusive) await exclusive.release().catch(() => {});
					hold.release();
				}
			}
		}
	},
);

test.skipIf(process.platform === "win32")(
	"a fresh open or close whose directory is replaced right after a hold check writes nothing into the new one",
	async () => {
		for (let round = 0; round < 3; round++) {
			for (let triggerCall = 1; triggerCall <= 8; triggerCall++) {
				const parent = directory();
				const agentDir = join(parent, `agent-fresh-${round}-${triggerCall}`);
				const movedDir = join(parent, `agent-fresh-gone-${round}-${triggerCall}`);
				const replacementDir = join(parent, `agent-fresh-next-${round}-${triggerCall}`);
				const intercom = join(agentDir, "intercom");
				mkdirSync(intercom, { recursive: true, mode: 0o700 });
				mkdirSync(join(replacementDir, "intercom"), { recursive: true, mode: 0o700 });
				const path = join(intercom, "ended-child-queue.sqlite");
				const hold = holdDirectory(intercom);
				assert.ok(hold);
				try {
					let calls = 0;
					let replaced = false;
					const held = () => {
						const ok = hold.held();
						calls += 1;
						if (calls === triggerCall && !replaced) {
							replaced = true;
							// Replace synchronously after the main-thread check passes, before the worker request runs.
							renameSync(agentDir, movedDir);
							renameSync(replacementDir, agentDir);
						}
						return ok;
					};
					const guard = { path: hold.path, identity: hold.identity, held };
					const outcome = await openLocalEndedChildQueueStore(path, "broker-b", false, {}, guard).then(
						async (store) => {
							await store.close().catch(() => {});
							return "opened" as const;
						},
						(error: unknown) => error,
					);
					if (!replaced) break;
					assert.ok(
						outcome instanceof Error,
						`round ${round} triggerCall ${triggerCall}: expected open to reject`,
					);
					assert.match(outcome.message, /was removed/);
					assert.deepEqual(
						readdirSync(intercom),
						[],
						`round ${round} triggerCall ${triggerCall}: no files or side directories leaked into replacement directory`,
					);
				} finally {
					hold.release();
				}
			}
		}

		// Closing a store whose directory is replaced before close starts must neither recreate the open lock file
		// nor unlink files in the replacement directory.
		for (let round = 0; round < 5; round++) {
			const parent = directory();
			const agentDir = join(parent, `agent-close-${round}`);
			const movedDir = join(parent, `agent-close-gone-${round}`);
			const replacementDir = join(parent, `agent-close-next-${round}`);
			const intercom = join(agentDir, "intercom");
			const nextIntercom = join(replacementDir, "intercom");
			mkdirSync(intercom, { recursive: true, mode: 0o700 });
			mkdirSync(nextIntercom, { recursive: true, mode: 0o700 });
			const withSentinel = round % 2 === 1;
			if (withSentinel) writeFileSync(join(nextIntercom, "ended-child-queue.sqlite-open.lock"), "replacement-lock");
			const path = join(intercom, "ended-child-queue.sqlite");
			const hold = holdDirectory(intercom);
			assert.ok(hold);
			try {
				const store = await openLocalEndedChildQueueStore(path, "broker-c", false, {}, hold);
				renameSync(agentDir, movedDir);
				renameSync(replacementDir, agentDir);
				await store.close();
				if (withSentinel) {
					assert.deepEqual(
						readdirSync(intercom),
						["ended-child-queue.sqlite-open.lock"],
						`round ${round}: close left replacement open-lock sentinel intact`,
					);
					assert.equal(
						readFileSync(join(intercom, "ended-child-queue.sqlite-open.lock"), "utf8"),
						"replacement-lock",
					);
				} else {
					assert.deepEqual(
						readdirSync(intercom),
						[],
						`round ${round}: close leaked no lock or holder artifacts into replacement directory`,
					);
				}
			} finally {
				hold.release();
			}
		}
	},
);

test.skipIf(process.platform === "win32")(
	"an open store whose directory is replaced during contended write-queue creation neither writes nor unlinks in the replacement directory",
	async () => {
		for (let triggerCall = 1; triggerCall <= 4; triggerCall++) {
			const parent = directory();
			const agentDir = join(parent, `agent-wq-create-${triggerCall}`);
			const movedDir = join(parent, `agent-wq-create-gone-${triggerCall}`);
			const replacementDir = join(parent, `agent-wq-create-next-${triggerCall}`);
			const intercom = join(agentDir, "intercom");
			const nextIntercom = join(replacementDir, "intercom");
			mkdirSync(intercom, { recursive: true, mode: 0o700 });
			mkdirSync(nextIntercom, { recursive: true, mode: 0o700 });
			const path = join(intercom, "ended-child-queue.sqlite");
			const hold = holdDirectory(intercom);
			assert.ok(hold);
			let armed = false;
			let calls = 0;
			let replaced = false;
			const guard = {
				path: hold.path,
				identity: hold.identity,
				held: () => {
					const ok = hold.held();
					if (armed && !replaced) {
						calls += 1;
						if (calls === triggerCall) {
							replaced = true;
							// Replace synchronously after the main-thread check passes, before the worker request runs.
							renameSync(agentDir, movedDir);
							renameSync(replacementDir, agentDir);
						}
					}
					return ok;
				},
			};
			const store = await openLocalEndedChildQueueStore(path, "broker-wq", false, {}, guard);
			const blocker = new DatabaseSync(path);
			let locked = false;
			try {
				blocker.exec("BEGIN IMMEDIATE");
				locked = true;
				armed = true;
				const result = await store.add(entry(`m-wq-${triggerCall}`)).then(
					() => "ok" as const,
					(error: unknown) => error,
				);
				if (replaced) {
					assert.ok(result instanceof Error, `triggerCall ${triggerCall}: expected write to fail after replace`);
					assert.deepEqual(
						readdirSync(intercom),
						[],
						`triggerCall ${triggerCall}: contended write leaked nothing into replacement directory`,
					);
				}
			} finally {
				if (locked) {
					try {
						blocker.exec("ROLLBACK");
					} catch {}
				}
				blocker.close();
				await store.close().catch(() => {});
				hold.release();
			}
		}
	},
);

test.skipIf(process.platform === "win32")(
	"a queued writer whose directory is replaced before leaving the queue neither unlinks nor touches replacement files",
	async () => {
		const parent = directory();
		const agentDir = join(parent, "agent-wq-leave");
		const movedDir = join(parent, "agent-wq-leave-gone");
		const replacementDir = join(parent, "agent-wq-leave-next");
		const intercom = join(agentDir, "intercom");
		const nextIntercom = join(replacementDir, "intercom");
		mkdirSync(intercom, { recursive: true, mode: 0o700 });
		mkdirSync(nextIntercom, { recursive: true, mode: 0o700 });
		const path = join(intercom, "ended-child-queue.sqlite");
		const hold = holdDirectory(intercom);
		assert.ok(hold);
		const store = await openLocalEndedChildQueueStore(path, "broker-wq-leave", false, {}, hold);
		const blocker = new DatabaseSync(path);
		let locked = false;
		try {
			blocker.exec("BEGIN IMMEDIATE");
			locked = true;
			const pending = store.add(entry("m-queued")).then(
				() => "ok" as const,
				(error: unknown) => error,
			);
			const writersDir = `${path}-writers`;
			const wakesDir = `${path}-wakes`;
			await vi.waitFor(() => {
				assert.ok(existsSync(writersDir) && readdirSync(writersDir).length > 0, "writer queued a ticket");
			});
			const ticketName = readdirSync(writersDir)[0]!;
			const holderNames = existsSync(`${path}-holders`) ? readdirSync(`${path}-holders`) : [];

			// Populate replacement directory with identically named ticket, wake notice, abandoned ticket, and holder record.
			const nextWriters = join(nextIntercom, "ended-child-queue.sqlite-writers");
			const nextWakes = join(nextIntercom, "ended-child-queue.sqlite-wakes");
			const nextHolders = join(nextIntercom, "ended-child-queue.sqlite-holders");
			mkdirSync(nextWriters, { recursive: true, mode: 0o700 });
			mkdirSync(nextWakes, { recursive: true, mode: 0o700 });
			mkdirSync(nextHolders, { recursive: true, mode: 0o700 });
			const sentinelTime = new Date(1_700_000_000_000);
			const nextTicketPath = join(nextWriters, ticketName);
			const nextWakePath = join(nextWakes, ticketName);
			const nextStalePath = join(nextWriters, "000000000000001-999999-1");
			writeFileSync(nextTicketPath, "replacement-ticket");
			writeFileSync(nextWakePath, "replacement-wake");
			writeFileSync(nextStalePath, "replacement-stale");
			utimesSync(nextTicketPath, sentinelTime, sentinelTime);
			utimesSync(nextWakePath, sentinelTime, sentinelTime);
			utimesSync(nextStalePath, sentinelTime, sentinelTime);
			for (const name of holderNames) writeFileSync(join(nextHolders, name), "replacement-holder");

			// Replace the directory while the stale writer is actively queued, then let it release its lock and close.
			renameSync(agentDir, movedDir);
			renameSync(replacementDir, agentDir);
			blocker.exec("ROLLBACK");
			locked = false;
			await pending;
			await store.close();

			// Every file in the replacement directory must remain intact with its original content and timestamp.
			assert.equal(readFileSync(join(writersDir, ticketName), "utf8"), "replacement-ticket");
			assert.equal(Math.trunc(statSync(join(writersDir, ticketName)).mtimeMs), sentinelTime.getTime());
			assert.equal(readFileSync(join(wakesDir, ticketName), "utf8"), "replacement-wake");
			assert.equal(Math.trunc(statSync(join(wakesDir, ticketName)).mtimeMs), sentinelTime.getTime());
			assert.equal(readFileSync(join(writersDir, "000000000000001-999999-1"), "utf8"), "replacement-stale");
			for (const name of holderNames) {
				assert.equal(readFileSync(join(`${path}-holders`, name), "utf8"), "replacement-holder");
			}
			assert.equal(
				existsSync(`${path}-open.lock`),
				false,
				"close must not recreate -open.lock in replacement directory",
			);
		} finally {
			if (locked) {
				try {
					blocker.exec("ROLLBACK");
				} catch {}
			}
			blocker.close();
			await store.close().catch(() => {});
			hold.release();
		}
	},
);

test.skipIf(process.platform === "win32")(
	"closing a held store succeeds when its worker-owned holder record is already missing",
	async () => {
		const parent = directory();
		const intercom = join(parent, "agent-holder-missing", "intercom");
		mkdirSync(intercom, { recursive: true, mode: 0o700 });
		const path = join(intercom, "ended-child-queue.sqlite");
		const hold = holdDirectory(intercom);
		assert.ok(hold);
		const holdersDir = `${path}-holders`;
		try {
			const store = await openLocalEndedChildQueueStore(path, "broker-holder-missing", false, {}, hold);
			assert.equal(await store.add(entry("m-holder-missing")), "added");
			assert.ok(existsSync(holdersDir), "holder directory created");
			const files = readdirSync(holdersDir);
			assert.equal(files.length, 1, "holder record file created");
			assert.match(readFileSync(join(holdersDir, files[0]!), "utf8"), /^free 0+\n$/);
			unlinkSync(join(holdersDir, files[0]!));
			await store.close();
		} finally {
			hold.release();
		}
	},
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"closing a held store succeeds when its worker-owned holder directory is read-only",
	async () => {
		const parent = directory();
		const intercom = join(parent, "agent-holder-readonly-dir", "intercom");
		mkdirSync(intercom, { recursive: true, mode: 0o700 });
		const path = join(intercom, "ended-child-queue.sqlite");
		const hold = holdDirectory(intercom);
		assert.ok(hold);
		const holdersDir = `${path}-holders`;
		try {
			const store = await openLocalEndedChildQueueStore(path, "broker-holder-readonly-dir", false, {}, hold);
			assert.equal(await store.add(entry("m-holder-readonly-dir")), "added");
			assert.ok(existsSync(holdersDir), "holder directory created");
			const files = readdirSync(holdersDir);
			assert.equal(files.length, 1, "holder record file created");
			assert.match(readFileSync(join(holdersDir, files[0]!), "utf8"), /^free 0+\n$/);
			chmodSync(holdersDir, 0o500);
			await store.close();
			assert.equal(
				existsSync(join(holdersDir, files[0]!)),
				true,
				"read-only directory prevented unlink as expected",
			);
		} finally {
			if (existsSync(holdersDir)) chmodSync(holdersDir, 0o700);
			hold.release();
		}
	},
);

test("an open store whose directory is no longer held creates no writer-queue directories under contention", async () => {
	const agentDir = join(directory(), "agent");
	const intercom = join(agentDir, "intercom");
	mkdirSync(intercom, { recursive: true, mode: 0o700 });
	const path = join(intercom, "ended-child-queue.sqlite");
	const hold = holdDirectory(intercom);
	assert.ok(hold);
	let stillHeld = true;
	const store = await openLocalEndedChildQueueStore(
		path,
		"broker-a",
		false,
		{},
		{
			path: hold.path,
			identity: hold.identity,
			held: () => stillHeld,
		},
	);
	opened.push(store);
	const blocker = new DatabaseSync(path);
	let locked = false;
	try {
		blocker.exec("BEGIN IMMEDIATE");
		locked = true;
		stillHeld = false;
		await assert.rejects(store.add(entry("m-contended")));
		assert.equal(existsSync(`${path}-writers`), false, "writers queue directory must not be created");
		assert.equal(existsSync(`${path}-wakes`), false, "wakes queue directory must not be created");
	} finally {
		if (locked) blocker.exec("ROLLBACK");
		blocker.close();
		hold.release();
	}
});

test.skipIf(process.platform === "win32")(
	"an open store whose directory is removed under write contention does not recreate the directory",
	async () => {
		const agentDir = join(directory(), "agent");
		const intercom = join(agentDir, "intercom");
		mkdirSync(intercom, { recursive: true, mode: 0o700 });
		const path = join(intercom, "ended-child-queue.sqlite");
		const hold = holdDirectory(intercom);
		assert.ok(hold);
		const store = await openLocalEndedChildQueueStore(path, "broker-a", false, {}, hold);
		opened.push(store);
		const blocker = new DatabaseSync(path);
		let locked = false;
		try {
			blocker.exec("BEGIN IMMEDIATE");
			locked = true;
			rmSync(agentDir, { recursive: true, force: true });
			assert.equal(existsSync(intercom), false);
			await assert.rejects(store.add(entry("m-contended")));
			assert.equal(existsSync(intercom), false, "contended write must not recreate the removed Intercom directory");
			assert.equal(existsSync(agentDir), false, "contended write must not recreate the removed agent directory");
		} finally {
			if (locked) {
				try {
					blocker.exec("ROLLBACK");
				} catch {}
			}
			blocker.close();
			hold.release();
		}
	},
);

test("a stale opener whose hold is lost after file creation refuses without deleting a replacement broker's live queue", async () => {
	const agentDir = join(directory(), "agent");
	const intercom = join(agentDir, "intercom");
	mkdirSync(intercom, { recursive: true, mode: 0o700 });
	const path = join(intercom, "ended-child-queue.sqlite");
	const hold = holdDirectory(intercom);
	assert.ok(hold);
	let lost = false;
	let initializedInode: string | undefined;
	const held = () => {
		if (lost) return false;
		if (existsSync(path)) {
			// Simulate a replacement broker initializing the newly created inode before the stale opener's post-check.
			const stats = statSync(path, { bigint: true });
			initializedInode = `${stats.dev}:${stats.ino}`;
			const live = new DatabaseSync(path);
			try {
				live.exec(
					"CREATE TABLE replacement_state (id TEXT PRIMARY KEY) STRICT; INSERT INTO replacement_state VALUES ('live-row')",
				);
			} finally {
				live.close();
			}
			lost = true;
			return false;
		}
		return true;
	};

	try {
		await assert.rejects(
			openLocalEndedChildQueueStore(
				path,
				"stale-broker",
				false,
				{},
				{ path: hold.path, identity: hold.identity, held },
			),
			/was removed/,
		);
		assert.equal(lost, true, "the post-creation hold check ran after the replacement broker initialized the inode");
		assert.equal(existsSync(path), true, "the replacement broker's database file must not be deleted");
		const afterStats = statSync(path, { bigint: true });
		assert.equal(`${afterStats.dev}:${afterStats.ino}`, initializedInode, "the initialized inode stays in place");
		const verify = new DatabaseSync(path, { readOnly: true });
		try {
			const row = verify.prepare("SELECT id FROM replacement_state").get() as { id: string } | undefined;
			assert.equal(row?.id, "live-row");
		} finally {
			verify.close();
		}
	} finally {
		hold.release();
	}
});

function longWindowsIntercomPath(base: string): {
	readonly agentDir: string;
	readonly intercom: string;
	readonly path: string;
} {
	const targetLen = 248;
	const fixedLen = join(base, "agent", "intercom", "ended-child-queue.sqlite").length;
	const segments: string[] = [];
	let remaining = Math.max(1, targetLen - fixedLen);
	while (remaining > 0) {
		const chunk = Math.min(remaining, 40);
		segments.push("d".repeat(chunk));
		remaining -= chunk + 1;
	}
	const agentDir = join(base, ...segments, "agent");
	const intercom = join(agentDir, "intercom");
	const path = join(intercom, "ended-child-queue.sqlite");
	assert.ok(path.length > 240, `expected Windows path > 240 chars, got ${path.length}`);
	return { agentDir, intercom, path };
}

test.runIf(process.platform === "win32")(
	"opens a local wake queue durably over the Windows plain-path limit",
	async () => {
		const { intercom, path } = longWindowsIntercomPath(directory());
		mkdirSync(intercom, { recursive: true, mode: 0o700 });
		const hold = holdDirectory(intercom);
		assert.ok(hold);
		try {
			const first = await openLocalEndedChildQueueStore(path, "broker-win-long-1", false, {}, hold);
			assert.equal(await first.add(entry("m-win-long")), "added");
			await first.close();

			const second = await openLocalEndedChildQueueStore(path, "broker-win-long-2", false, {}, hold);
			opened.push(second);
			assert.deepEqual(
				(await second.load()).rows.map((row) => row.messageId),
				["m-win-long"],
			);
		} finally {
			hold.release();
		}
	},
);

test.runIf(process.platform === "win32")(
	"does not recreate a removed directory over the Windows plain-path limit",
	async () => {
		const { agentDir, intercom, path } = longWindowsIntercomPath(directory());
		mkdirSync(intercom, { recursive: true, mode: 0o700 });
		const hold = holdDirectory(intercom);
		assert.ok(hold);
		try {
			let removed = false;
			const held = () => {
				const ok = hold.held();
				if (!removed) {
					removed = true;
					rmSync(agentDir, { recursive: true, force: true });
				}
				return ok;
			};
			await assert.rejects(
				openLocalEndedChildQueueStore(
					path,
					"broker-win-long-rm",
					false,
					{},
					{ path: hold.path, identity: hold.identity, held },
				),
				/was removed/,
			);
			assert.equal(existsSync(intercom), false, "the removed long Windows Intercom directory must not be recreated");
			assert.equal(existsSync(agentDir), false, "the removed long Windows agent directory must not be recreated");
		} finally {
			hold.release();
		}
	},
);

test("a message kept once is kept once: the same id again is a duplicate", async () => {
	const store = await open(join(directory(), "ended-child-queue.sqlite"), "broker-1");
	assert.equal(await store.add(entry("m1")), "added");
	assert.equal(await store.add(entry("m1")), "duplicate");
	assert.equal((await store.load()).rows.length, 1);
});

test("a broker that took the rows over fences out the one before it: its later writes change nothing", async () => {
	const path = join(directory(), "ended-child-queue.sqlite");
	const hung = await open(path, "broker-1");
	await hung.add(entry("m1"));
	await hung.add(entry("m2"));
	const next = await open(path, "broker-2");
	assert.equal((await next.load()).rows.length, 2);
	// The take-over is the first of its writes; one more of them proves it committed.
	await next.fail("m2", "proved", 1);
	// The earlier instance comes back to life and deletes what it thinks it still holds.
	await hung.remove(["m1"]);
	assert.deepEqual(
		(await next.load()).rows.map((row) => row.messageId),
		["m1", "m2"],
		"nothing it no longer holds is deleted",
	);
	await next.remove(["m1"]);
	assert.deepEqual(
		(await next.load()).rows.map((row) => row.messageId),
		["m2"],
	);
});

test("a failure for a sender that is away is kept, with its reason, until it is told", async () => {
	const path = join(directory(), "ended-child-queue.sqlite");
	const store = await open(path, "broker-1");
	await store.add(entry("m1"));
	await store.fail("m1", "its launching session ended", 7_000);
	await store.close();
	const next = await open(path, "broker-2");
	assert.deepEqual(
		(await next.load()).rows.map((row) => [row.messageId, row.failed]),
		[["m1", { reason: "its launching session ended", at: 7_000 }]],
	);
});

test("a store retired by a broker that kept the queue in memory delivers nothing it kept before, under a new identity", async () => {
	const path = join(directory(), "ended-child-queue.sqlite");
	const earlier = await open(path, "broker-1");
	await earlier.add(entry("m1"));
	const id = earlier.id;
	await earlier.close();
	// A broker in between told its sessions m1 was lost: the next one opens the store retired.
	const next = await open(path, "broker-3", true);
	assert.notEqual(next.id, id, "senders that kept m1 under the old identity learn it is gone");
	assert.deepEqual((await next.load()).rows, []);
	await next.add(entry("m2"));
	await next.close();
	const after = await open(path, "broker-4");
	assert.equal(after.id, next.id);
	assert.deepEqual(
		(await after.load()).rows.map((row) => row.messageId),
		["m2"],
	);
});

test("one write that fails fails only its own caller, not the others committed with it", async () => {
	const store = await open(join(directory(), "ended-child-queue.sqlite"), "broker-1");
	const bad = { ...entry("bad"), request: { cyclic: undefined as unknown } } as EndedQueueEntry;
	(bad.request as { cyclic: unknown }).cyclic = bad.request;
	const results = await Promise.allSettled([store.add(entry("m1")), store.add(bad), store.add(entry("m2"))]);
	assert.deepEqual(
		results.map((result) => result.status),
		["fulfilled", "rejected", "fulfilled"],
	);
	assert.deepEqual(
		(await store.load()).rows.map((row) => row.messageId),
		["m1", "m2"],
	);
});

test("in a shared database each broker home keeps its own rows and identity, under the prefix", async () => {
	const database = await openNodeSqliteDatabase(join(directory(), "shared.sqlite"));
	try {
		const a = await openSqlEndedChildQueueStore({ database, prefix: "p_" }, { home: "host-a", holder: "broker-a" });
		const b = await openSqlEndedChildQueueStore({ database, prefix: "p_" }, { home: "host-b", holder: "broker-b" });
		await a.add(entry("a1"));
		await b.add(entry("b1"));
		assert.notEqual(a.id, b.id);
		assert.deepEqual(
			(await a.load()).rows.map((row) => row.messageId),
			["a1"],
		);
		assert.deepEqual(
			(await b.load()).rows.map((row) => row.messageId),
			["b1"],
		);
		const tables = await database.all<{ name: string }>(
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'p_intercom_ended_child_%' ORDER BY name",
		);
		assert.deepEqual(
			tables.map((table) => table.name),
			[
				"p_intercom_ended_child_bodies",
				"p_intercom_ended_child_meta",
				"p_intercom_ended_child_queue",
				"p_intercom_ended_child_wakes",
			],
		);
		await a.close();
		await b.close();
	} finally {
		await database.close();
	}
});

test("under another process's write lock, a message's write fails within one lock wait, and those behind it at once", async () => {
	const path = join(directory(), "ended-child-queue.sqlite");
	const database = await openNodeSqliteDatabase(path);
	const store = await openSqlEndedChildQueueStore(
		{ database, prefix: "" },
		{ home: "local", holder: "broker-1", lockWaitMs: 300 },
	);
	const { DatabaseSync } = await import("node:sqlite");
	const other = new DatabaseSync(path);
	other.exec("BEGIN IMMEDIATE");
	try {
		const started = performance.now();
		const first = store.add(entry("m1")).then(
			() => "kept",
			() => performance.now() - started,
		);
		// Asked for while the first waits for the lock: behind it, in the next batch.
		await new Promise((resolve) => setTimeout(resolve, 50));
		const behind = store.add(entry("m2")).then(
			() => "kept",
			() => performance.now() - started,
		);
		const [firstFailedAt, behindFailedAt] = await Promise.all([first, behind]);
		assert.equal(typeof firstFailedAt, "number", "the first fails: the lock is not free");
		assert.equal(typeof behindFailedAt, "number");
		// Measured from the first one's failure, not from the start: on a loaded host the first one's wait itself runs late.
		assert.ok(
			(behindFailedAt as number) - (firstFailedAt as number) < 300,
			`the one behind failed ${(behindFailedAt as number) - (firstFailedAt as number)} ms after the first, not a second lock wait later`,
		);
	} finally {
		other.exec("ROLLBACK");
		other.close();
	}
	// The lock is free again: once the breaker's wait is over, writes go through (twice its wait: a timer may fire early
	// by the event loop's own lag).
	await new Promise((resolve) => setTimeout(resolve, 2 * 300));
	assert.equal(await store.add(entry("m3")), "added");
	await store.close();
	await database.close();
});

test("a full queue is read a page at a time, and the event loop runs between pages", async () => {
	const path = join(directory(), "ended-child-queue.sqlite");
	const writer = await open(path, "broker-1");
	const big = "x".repeat(400 * 1024);
	for (let index = 0; index < 8; index++)
		await writer.add({ ...entry(`m${index}`, "subagent-worker-1", big), bytes: big.length });
	await writer.close();
	const next = await open(path, "broker-2");
	const pages: string[][] = [];
	let ticks = 0;
	const ticker = setInterval(() => {
		ticks += 1;
	}, 0);
	const turns: number[] = [];
	try {
		const { rows } = await next.load((page) => {
			pages.push(page.map((row) => row.messageId));
			turns.push(ticks);
		});
		assert.deepEqual(
			rows.map((row) => row.messageId),
			["m0", "m1", "m2", "m3", "m4", "m5", "m6", "m7"],
		);
	} finally {
		clearInterval(ticker);
	}
	assert.deepEqual(pages.flat(), ["m0", "m1", "m2", "m3", "m4", "m5", "m6", "m7"], "in order, each once");
	assert.ok(
		pages.every((page) => page.length <= 2),
		`at most about 1 MiB a page: ${JSON.stringify(pages)}`,
	);
	assert.ok(new Set(turns).size > 1, "timers ran between pages");
	assert.deepEqual(await next.targets(), ["subagent-worker-1"]);
});

/** The bytes the store's file and its write-ahead log take on disk now. */
function onDisk(path: string): number {
	return [path, `${path}-wal`].reduce((total, file) => total + (existsSync(file) ? statSync(file).size : 0), 0);
}

async function fillAndDrain(store: EndedChildQueueStore, count: number): Promise<void> {
	const big = "x".repeat(1024 * 1024 - 64);
	const ids = Array.from({ length: count }, (_, index) => `m${index}`);
	for (const id of ids) await store.add({ ...entry(id, "subagent-worker-1", big), bytes: big.length });
	await store.remove(ids);
}

/** The file's auto-vacuum mode: 0 none, 2 incremental. */
async function autoVacuum(path: string): Promise<number> {
	const { DatabaseSync } = await import("node:sqlite");
	const check = new DatabaseSync(path, { readOnly: true });
	try {
		return (check.prepare("PRAGMA auto_vacuum").get() as { auto_vacuum: number }).auto_vacuum;
	} finally {
		check.close();
	}
}

test("the store gives its disk space back once its queue drains", async () => {
	const path = join(directory(), "ended-child-queue.sqlite");
	const store = await open(path, "broker-1");
	assert.equal(await autoVacuum(path), 2, "a new file can give space back");
	await fillAndDrain(store, 24);
	await vi.waitFor(() => assert.ok(onDisk(path) < 4 * 1024 * 1024, `still ${onDisk(path)} bytes`), {
		timeout: 20_000,
		interval: 50,
	});
	// It is still the same store, and keeps working.
	assert.equal(await store.add(entry("after")), "added");
	assert.deepEqual(
		(await store.load()).rows.map((row) => row.messageId),
		["after"],
	);
});

test("a store from before that cannot give space back is converted once its queue is empty, and then does", async () => {
	const path = join(directory(), "ended-child-queue.sqlite");
	const first = await open(path, "broker-1");
	await first.close();
	// As a broker of the earlier release left it: no auto-vacuum.
	const { DatabaseSync } = await import("node:sqlite");
	const earlier = new DatabaseSync(path);
	earlier.exec("PRAGMA auto_vacuum = NONE; VACUUM;");
	earlier.close();
	const store = await open(path, "broker-2");
	await fillAndDrain(store, 24);
	await vi.waitFor(() => assert.ok(onDisk(path) < 4 * 1024 * 1024, `still ${onDisk(path)} bytes`), {
		timeout: 20_000,
		interval: 50,
	});
	assert.equal(await autoVacuum(path), 2, "incremental");
});

test("a store from before that holds messages is not converted while they wait, only once it is opened empty", async () => {
	const path = join(directory(), "ended-child-queue.sqlite");
	const holding = await open(path, "broker-1");
	await holding.add(entry("waiting"));
	await holding.close();
	// As a broker of the earlier release left it: no auto-vacuum, a message waiting.
	const { DatabaseSync } = await import("node:sqlite");
	const earlier = new DatabaseSync(path);
	earlier.exec("PRAGMA auto_vacuum = NONE; VACUUM;");
	earlier.close();
	// Opened with a message waiting: rewriting it now would cost as much as the queue holds.
	const busy = await open(path, "broker-3");
	assert.equal(await autoVacuum(path), 0);
	await busy.load();
	await fillAndDrain(busy, 8);
	await busy.remove(["waiting"]);
	await sleep(500);
	assert.equal(await autoVacuum(path), 0, "not converted while it runs");
	await busy.close();
	const empty = await open(path, "broker-4");
	assert.equal(await autoVacuum(path), 2, "converted when opened empty");
	await vi.waitFor(() => assert.ok(onDisk(path) < 4 * 1024 * 1024, `still ${onDisk(path)} bytes`), {
		timeout: 20_000,
		interval: 50,
	});
	await empty.close();
});

/**
 * How long the store's message writes wait for another process's lock in the test below. A write that waited behind the
 * store's tidy-up would take that long; one that goes ahead at once takes only its own commit, which a loaded Windows
 * runner has stretched past a second. Five seconds keeps the two far apart.
 */
const TIDY_UP_LOCK_WAIT_MS = 5_000;

test("giving space back after a drain never waits for another process's write lock: a message sent once it is free is kept", async () => {
	const path = join(directory(), "ended-child-queue.sqlite");
	const database = await openNodeSqliteDatabase(path);
	const store = await openSqlEndedChildQueueStore(
		{ database, prefix: "" },
		{ home: "local", holder: "broker-1", lockWaitMs: TIDY_UP_LOCK_WAIT_MS, compact: true },
	);
	// Another process takes the write lock while the store tidies up after a drain (once the freed pages are folded
	// into the file), and holds it for longer than a message write waits for it.
	const { DatabaseSync } = await import("node:sqlite");
	let other: InstanceType<typeof DatabaseSync> | undefined;
	let release: ReturnType<typeof setTimeout> | undefined;
	let holding = false;
	const released = Promise.withResolvers<void>();
	const exec = database.exec.bind(database);
	database.exec = async (sql) => {
		await exec(sql);
		if (other === undefined && /wal_checkpoint/i.test(sql)) {
			const holder = new DatabaseSync(path);
			other = holder;
			holder.exec("BEGIN IMMEDIATE");
			holding = true;
			release = setTimeout(() => {
				holder.exec("ROLLBACK");
				holder.close();
				holding = false;
				released.resolve();
			}, TIDY_UP_LOCK_WAIT_MS + 300);
		}
	};
	try {
		await fillAndDrain(store, 4);
		await vi.waitFor(() => assert.ok(other !== undefined, "the store tidied up"), { timeout: 10_000, interval: 10 });
		await released.promise;
		// The lock is free again: a message sent now is kept, at once: within less than a lock wait.
		const started = performance.now();
		assert.equal(await store.add(entry("after")), "added");
		const keptAfterMs = performance.now() - started;
		assert.ok(keptAfterMs < TIDY_UP_LOCK_WAIT_MS, `kept after ${keptAfterMs.toFixed(0)} ms`);
	} finally {
		clearTimeout(release);
		if (holding) other?.close();
		await store.close();
		await database.close();
	}
});

test("a small drain with no space to give back costs no transaction beyond its writes, nor does opening an empty store", async () => {
	const path = join(directory(), "ended-child-queue.sqlite");
	const database = await openNodeSqliteDatabase(path);
	let transactions = 0;
	const transaction = database.transaction.bind(database);
	database.transaction = ((callback, options) => {
		if (options?.readOnly !== true) transactions += 1;
		return transaction(callback, options);
	}) as typeof database.transaction;
	let maintenance = 0;
	const maintain = database.tryMaintenance!.bind(database);
	database.tryMaintenance = async (callback) => {
		const ran = await maintain(callback);
		if (ran) maintenance += 1;
		return ran;
	};
	const store = await openSqlEndedChildQueueStore(
		{ database, prefix: "" },
		{ home: "local", holder: "broker-1", compact: true },
	);
	await sleep(300);
	const opened = transactions;
	// A new database's setup may run in a transaction tried without waiting: it is the open's, not housekeeping.
	const openedMaintenance = maintenance;
	for (let index = 0; index < 20; index++) {
		await store.add(entry(`m${index}`));
		await store.remove([`m${index}`]);
	}
	await sleep(300);
	await store.close();
	// One for each message written and one for each removed, as without giving space back.
	assert.equal(transactions - opened, 40);
	assert.equal(maintenance - openedMaintenance, 0, "no housekeeping transaction after a drain");
	await database.close();
});

/** Room for a timer that fires early by the event loop's own lag, on a wait as long as the store's lock wait. */
const TIMER_LAG_MARGIN_MS = 1_000;
/** How often the test counts event-loop timer turns while the store waits out another process's lock. */
const WAIT_TICK_INTERVAL_MS = 50;
/**
 * Minimum timer turns expected while waiting out the full 5 s lock (`ENDED_QUEUE_LOCK_WAIT_MS`): a synchronous
 * `busy_timeout` or busy spin blocks the loop and produces 0 turns, whereas off-thread waiting fires ~100 ticks.
 */
const MIN_TICKS_DURING_LOCK_WAIT = 20;

test("after a write waits out another process's lock and the next is refused at once, later writes go through and the store closes", async () => {
	const path = join(directory(), "ended-child-queue.sqlite");
	// Opened as a broker opens it: its writes wait 5 s for another process's write lock.
	const store = await open(path, "broker-1");
	const other = new DatabaseSync(path);
	other.exec("BEGIN IMMEDIATE");
	let waitTicks = 0;
	let refusedTicks = 0;
	let refusedMs = 0;
	let waitElu = performance.eventLoopUtilization();
	let refusedElu = performance.eventLoopUtilization();
	try {
		// Measure only while the store waits out the lock — excluding the test fixture's own synchronous SQLite
		// open/BEGIN/ROLLBACK/close calls on the main thread.
		let ticks = 0;
		const ticker = setInterval(() => {
			ticks += 1;
		}, WAIT_TICK_INTERVAL_MS);
		try {
			const beforeWait = performance.eventLoopUtilization();
			await assert.rejects(store.add(entry("m1")), /locked/, "the first write waits out the lock, then fails");
			waitTicks = ticks;
			const beforeRefusedTicks = ticks;
			const beforeRefusedElu = performance.eventLoopUtilization();
			const refusedStarted = performance.now();
			await assert.rejects(store.add(entry("m2")), /locked/, "the next one, within a lock wait, fails at once");
			refusedMs = performance.now() - refusedStarted;
			refusedElu = performance.eventLoopUtilization(beforeRefusedElu);
			refusedTicks = ticks - beforeRefusedTicks;
			waitElu = performance.eventLoopUtilization(beforeWait);
		} finally {
			clearInterval(ticker);
		}
	} finally {
		other.exec("ROLLBACK");
		other.close();
	}
	assert.ok(
		waitTicks >= MIN_TICKS_DURING_LOCK_WAIT,
		`expected at least ${MIN_TICKS_DURING_LOCK_WAIT} event-loop timer ticks during the 5 s lock wait, got ${waitTicks}`,
	);
	assert.ok(
		waitElu.utilization < 0.5 && waitElu.idle > waitElu.active,
		`expected the event loop to stay mostly idle across lock wait and immediate refusal (active=${waitElu.active.toFixed(1)} ms, idle=${waitElu.idle.toFixed(1)} ms, utilization=${waitElu.utilization.toFixed(3)})`,
	);
	assert.ok(
		refusedTicks < waitTicks &&
			refusedMs < ENDED_QUEUE_LOCK_WAIT_MS / 2 &&
			refusedElu.active < ENDED_QUEUE_LOCK_WAIT_MS / 4,
		`expected the second write to be refused immediately without waiting or blocking (${refusedTicks} ticks vs ${waitTicks}, wall=${refusedMs.toFixed(1)} ms, active=${refusedElu.active.toFixed(1)} ms)`,
	);
	// Writes are refused at once for a lock wait after the first failed; that wait is over once this one is (with room
	// for a timer that fires early by the event loop's own lag).
	await sleep(ENDED_QUEUE_LOCK_WAIT_MS + TIMER_LAG_MARGIN_MS);
	// The lock is free and the wait is over: a write now is kept, and a remove goes through.
	const settled = (write: Promise<unknown>) =>
		Promise.race([write, sleep(ENDED_QUEUE_LOCK_WAIT_MS).then(() => "still waiting")]);
	assert.equal(await settled(store.add(entry("m3"))), "added");
	assert.equal(await settled(store.remove(["m3"])), undefined);
	assert.equal(await settled(store.close().then(() => "closed")), "closed");
}, 60_000);

test("the store still gives its disk space back after another process held its write lock", async () => {
	const path = join(directory(), "ended-child-queue.sqlite");
	const database = await openNodeSqliteDatabase(path, { lockWaitMs: 300 });
	const store = await openSqlEndedChildQueueStore(
		{ database, prefix: "" },
		{ home: "local", holder: "broker-1", lockWaitMs: 300, compact: true },
	);
	// Another process holds the write lock: a message's write waits for it, and fails.
	const { DatabaseSync } = await import("node:sqlite");
	const other = new DatabaseSync(path);
	other.exec("BEGIN IMMEDIATE");
	await assert.rejects(store.add(entry("refused")));
	other.exec("ROLLBACK");
	other.close();
	// Once the breaker's wait is over (twice it, for a timer that fires early), a queue fills and drains: its space is
	// given back as before.
	await sleep(2 * 300);
	await fillAndDrain(store, 8);
	await vi.waitFor(() => assert.ok(onDisk(path) < 4 * 1024 * 1024, `still ${onDisk(path)} bytes`), {
		timeout: 20_000,
		interval: 50,
	});
	await store.close();
	await database.close();
});

test("a message whose delete failed, queued again and refused, is still deleted once another process lets go of the lock", async () => {
	const path = join(directory(), "ended-child-queue.sqlite");
	const database = await openNodeSqliteDatabase(path, { lockWaitMs: 300 });
	const store = await openSqlEndedChildQueueStore(
		{ database, prefix: "" },
		{ home: "local", holder: "broker-1", lockWaitMs: 300, compact: true },
	);
	const key = { ownerSessionId: "owner-1", ownerHost: "owner-host", childKey: "subagent-worker-1" };
	await store.add(entry("m1"));
	// Another process holds the write lock: the delete of the delivered message fails, and so does a retry of the same
	// message by its sender.
	const { DatabaseSync } = await import("node:sqlite");
	const other = new DatabaseSync(path);
	other.exec("BEGIN IMMEDIATE");
	try {
		await assert.rejects(store.remove(["m1"]));
		await assert.rejects(store.add(entry("m1")));
	} finally {
		other.exec("ROLLBACK");
		other.close();
	}
	// The lock is free for good: the delete goes through, and the message no longer counts.
	await vi.waitFor(
		async () => {
			assert.deepEqual((await store.load()).rows, []);
			assert.equal(store.counted(key).total, 0);
		},
		{ timeout: 30_000, interval: 100 },
	);
	await store.close();
	await database.close();
});

test("on a database without idle-only maintenance, a failed delete is tried again in the queue's own lock domain, not the whole database's", async () => {
	const path = join(directory(), "ended-child-queue.sqlite");
	const database = await openNodeSqliteDatabase(path, { lockWaitMs: 300 });
	// As on a shared server database, which runs no step only while it is idle.
	(database as { tryMaintenance?: unknown }).tryMaintenance = undefined;
	const concurrency: unknown[] = [];
	let recording = false;
	const transaction = database.transaction.bind(database);
	database.transaction = ((callback, options) => {
		if (recording && options?.readOnly !== true) concurrency.push(options?.concurrency);
		return transaction(callback, options);
	}) as typeof database.transaction;
	const store = await openSqlEndedChildQueueStore(
		{ database, prefix: "" },
		{ home: "local", holder: "broker-1", lockWaitMs: 300 },
	);
	recording = true;
	await store.add(entry("m1"));
	const { DatabaseSync } = await import("node:sqlite");
	const other = new DatabaseSync(path);
	other.exec("BEGIN IMMEDIATE");
	try {
		await assert.rejects(store.remove(["m1"]));
	} finally {
		other.exec("ROLLBACK");
		other.close();
	}
	await vi.waitFor(async () => assert.deepEqual((await store.load()).rows, []), { timeout: 30_000, interval: 100 });
	await store.close();
	await database.close();
	// The message writes, the failed delete and its retry: each in the queue's domain.
	assert.ok(concurrency.length >= 3, `${concurrency.length} transactions`);
	assert.deepEqual(
		[...new Set(concurrency.map((each) => JSON.stringify(each)))],
		[JSON.stringify({ kind: "serial", domain: "intercom_ended_child_queue" })],
	);
});

test("counting what a store kept takes a few statements, however far apart the rows' sequence numbers are", async () => {
	const path = join(directory(), "ended-child-queue.sqlite");
	const earlier = await open(path, "broker-1");
	await earlier.add(entry("old"));
	await earlier.add(entry("new"));
	await earlier.close();
	// A shared database numbers the rows of every home in one sequence, never reused: millions apart, in time.
	const { DatabaseSync } = await import("node:sqlite");
	const raw = new DatabaseSync(path);
	raw.exec("UPDATE intercom_ended_child_queue SET seq = 4000000 WHERE message_id = 'new'");
	raw.close();
	const database = await openNodeSqliteDatabase(path);
	let statements = 0;
	for (const method of ["all", "get", "run", "exec"] as const) {
		const call = database[method].bind(database) as (...args: unknown[]) => Promise<unknown>;
		(database as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
			statements += 1;
			return call(...args);
		};
	}
	const store = await openSqlEndedChildQueueStore(
		{ database, prefix: "" },
		{ home: "local", holder: "broker-2", ownsDatabase: true },
	);
	// Counted as the broker takes them up again.
	await store.load();
	await store.whenCounted();
	// Each round trip to a remote database counts against how long a message waits for the count.
	assert.ok(statements < 20, `${statements} statements to open a store of 2 rows and count them`);
	assert.deepEqual(
		store.counted({ ownerSessionId: "owner-1", ownerHost: "owner-host", childKey: "subagent-worker-1" }),
		{ child: 10, total: 10, counting: false },
	);
	await store.close();
});

/** How many statements opening a store at `path` sends its database, until the open resolves. */
async function statementsToOpen(path: string): Promise<number> {
	const database = await openNodeSqliteDatabase(path);
	let statements = 0;
	for (const method of ["all", "get", "run", "exec", "transaction"] as const) {
		const call = database[method].bind(database) as (...args: unknown[]) => Promise<unknown>;
		(database as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
			statements += 1;
			return call(...args);
		};
	}
	const store = await openSqlEndedChildQueueStore(
		{ database, prefix: "" },
		{ home: "local", holder: "broker-2", ownsDatabase: true, compact: true },
	);
	const opened = statements;
	await store.close();
	return opened;
}

test("opening a store reads none of the rows it kept: a broker decides on a full store as soon as on an empty one", async () => {
	const empty = join(directory(), "ended-child-queue.sqlite");
	await (await open(empty, "broker-1")).add(entry("one"));
	const full = join(directory(), "ended-child-queue.sqlite");
	const earlier = await open(full, "broker-1");
	await Promise.all(Array.from({ length: 20_000 }, (_, index) => earlier.add(entry(`m${index}`))));
	await earlier.close();
	for (const store of opened.splice(0)) await store.close();
	// On a cold disk, reading a full store's rows before deciding on it outlasted the broker's open wait.
	assert.equal(await statementsToOpen(full), await statementsToOpen(empty));
}, 60_000);

test("openIntercomBrokerState precreates the ended-child queue schema so opening a new home runs zero DDL inside openWaitMs", async () => {
	const path = join(directory(), "shared.sqlite");
	const prefix = "pre_";
	let recordSql = false;
	const sqlAfterStateOpen: string[] = [];
	const { state, bus } = await openIntercomBrokerState({
		prefix,
		openDatabase: async () => {
			const db = await openNodeSqliteDatabase(path);
			for (const method of ["all", "get", "run", "exec"] as const) {
				const orig = db[method].bind(db) as (...args: unknown[]) => Promise<unknown>;
				(db as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
					if (recordSql && typeof args[0] === "string") sqlAfterStateOpen.push(args[0]);
					return orig(...args);
				};
			}
			const origTx = db.transaction.bind(db);
			db.transaction = (callback, options) =>
				origTx(
					(tx) =>
						callback({
							exec: (sql) => {
								if (recordSql) sqlAfterStateOpen.push(sql);
								return tx.exec(sql);
							},
							run: (sql, ...params) => {
								if (recordSql) sqlAfterStateOpen.push(sql);
								return tx.run(sql, ...params);
							},
							get: (sql, ...params) => {
								if (recordSql) sqlAfterStateOpen.push(sql);
								return tx.get(sql, ...params);
							},
							all: (sql, ...params) => {
								if (recordSql) sqlAfterStateOpen.push(sql);
								return tx.all(sql, ...params);
							},
						}),
					options,
				);
			return db;
		},
	});
	try {
		// Tables exist immediately after openIntercomBrokerState, before openEndedChildQueue is called.
		const probe = await openNodeSqliteDatabase(path);
		try {
			const tables = await probe.all<{ name: string }>(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'pre_intercom_ended_child_%' ORDER BY name",
			);
			assert.deepEqual(
				tables.map((t) => t.name),
				[
					"pre_intercom_ended_child_bodies",
					"pre_intercom_ended_child_meta",
					"pre_intercom_ended_child_queue",
					"pre_intercom_ended_child_wakes",
				],
			);
		} finally {
			await probe.close();
		}

		// Opening the ended-child queue for a brand-new home must run zero DDL or sqlite_master schema scans.
		recordSql = true;
		const store = await state.openEndedChildQueue!({ home: "home-brand-new", holder: "broker-1" });
		opened.push(store);
		const ddl = sqlAfterStateOpen.filter((sql) => /\b(CREATE|sqlite_master)\b/i.test(sql));
		assert.deepEqual(ddl, [], `expected zero DDL statements on openEndedChildQueue, saw:\n${ddl.join("\n")}`);
	} finally {
		await bus.close().catch(() => {});
		await state.close().catch(() => {});
	}
});
