/**
 * A new interactive session on a storage adapter, such as PostgreSQL, starts before the adapter's store opens: the
 * session runs on an in-memory store, the store opens in the background, and the session then moves there with every
 * entry, in order. A failed open leaves the session unsaved, says why, and opens again when something needs the store.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { parseArgs } from "../src/cli/args.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import {
	bindSessionStoreLater,
	type SessionStoreBindingState,
	sessionStoreBinding,
	sessionStoreFailureText,
	sessionStoreMove,
	sessionStoreReady,
} from "../src/core/session-store-binding.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { StorageUnavailableError } from "../src/core/storage/errors.ts";
import { openNodeSqliteDatabase } from "../src/core/storage/node-sqlite.ts";
import type { StorageSelection } from "../src/core/storage/provider.ts";
import { MemorySessionStore } from "../src/core/storage/session/memory-session-store.ts";
import { SqlSessionStore } from "../src/core/storage/session/sql-session-store.ts";
import type { SessionStore } from "../src/core/storage/session/types.ts";
import { openCliSession, refreshSessionStorage } from "../src/main-session.ts";
import { SESSION_NOT_SAVED_STATUS_KEY, showSessionStoreStatus } from "../src/modes/interactive/session-store-status.ts";

interface AdapterControl {
	opens: number;
	/** How many databases the adapter opened have closed. */
	closes: number;
	failures: number;
	release: () => void;
	gate: Promise<void>;
}

const CONTROL = Symbol.for("atomic.test.session-store-opens-later");

/**
 * An adapter whose open waits until the test releases it, and fails as many times as the test says. It counts the
 * databases it opened that closed.
 */
const ADAPTER_SOURCE = `import { openNodeSqliteDatabase } from "@bastani/atomic/storage";
const control = () => globalThis[Symbol.for("atomic.test.session-store-opens-later")];
export default {
	atomicStorageAdapter: 1,
	async openDatabase(options) {
		control().opens++;
		await control().gate;
		if (control().failures > 0) {
			control().failures--;
			throw new Error("connect ECONNREFUSED 10.0.0.5:5432");
		}
		const database = await openNodeSqliteDatabase(String(options.path));
		const close = database.close.bind(database);
		database.close = async () => {
			await close();
			control().closes++;
		};
		return database;
	},
};
`;

let root: string;
let agentDir: string;
let cwd: string;
let databasePath: string;
let adapterPath: string;
let control: AdapterControl;

function newControl(failures = 0): AdapterControl {
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { opens: 0, closes: 0, failures, release, gate };
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "atomic-store-opens-later-"));
	agentDir = join(root, "agent");
	cwd = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	databasePath = join(root, "shared.sqlite");
	adapterPath = join(root, "adapter.mjs");
	writeFileSync(adapterPath, ADAPTER_SOURCE);
	control = newControl();
	(globalThis as Record<symbol, unknown>)[CONTROL] = control;
});

afterEach(() => {
	delete (globalThis as Record<symbol, unknown>)[CONTROL];
	vi.restoreAllMocks();
	rmSync(root, { recursive: true, force: true });
});

const selection = (): StorageSelection => ({ kind: "adapter", module: adapterPath, options: { path: databasePath } });

async function startNewSession(args: string[] = []): Promise<SessionManager> {
	const opened = await openCliSession(parseArgs(args), cwd, SettingsManager.inMemory(), {
		agentDir,
		sessionStorage: selection(),
		trusted: () => false,
		storeOpensLater: true,
	});
	assert.notEqual(opened, "cancelled");
	if (opened === "cancelled") throw new Error("cancelled");
	await opened.releaseClaim();
	return opened.sessionManager;
}

/**
 * The session's entry types as the shared database holds them, read through a store of its own. The store does not
 * close the database it was given, so the database closes after it: an open file cannot be removed on Windows.
 */
async function savedEntryTypes(sessionId: string): Promise<string[]> {
	const database = await openNodeSqliteDatabase(databasePath);
	try {
		const store = await SqlSessionStore.open(database);
		try {
			const saved = await SessionManager.open(store, sessionId, undefined, { history: "full" });
			return saved.getEntries().map((entry) => entry.type);
		} finally {
			await store.close();
		}
	} finally {
		await database.close();
	}
}

describe("a new session on a storage adapter starts before the adapter's store opens", () => {
	test("the session starts while the store's open is still waiting, and moves there with its entries in order", async () => {
		const manager = await startNewSession();
		try {
			assert.equal(manager.isPersisted(), false, "the session starts on the in-memory store");
			await manager.appendModelChange("anthropic", "claude-sonnet-4");
			await manager.appendThinkingLevelChange("high");
			await manager.appendSessionInfo("startup notes");

			control.release();
			sessionStoreBinding(manager)?.allowMove();
			await sessionStoreReady(manager);

			assert.equal(manager.isPersisted(), true, "the session lives in the adapter's store");
			await manager.appendLabelChange(manager.getEntries()[0]!.id, "after the move");
			assert.deepEqual(await savedEntryTypes(manager.getSessionId()), [
				"model_change",
				"thinking_level_change",
				"session_info",
				"label",
			]);
		} finally {
			await manager.getSessionStore().close();
		}
	});

	test("the session stays where it is until startup lets the opened store take it", async () => {
		const manager = await startNewSession();
		try {
			control.release();
			await new Promise((resolve) => setTimeout(resolve, 50));
			assert.equal(control.opens, 1);
			assert.equal(manager.isPersisted(), false, "an opened store waits for startup's own writes");
			sessionStoreBinding(manager)?.allowMove();
			await sessionStoreReady(manager);
			assert.equal(manager.isPersisted(), true);
		} finally {
			await manager.getSessionStore().close();
		}
	});

	test("every caller that needs the store waits on the one open in flight", async () => {
		const manager = await startNewSession();
		try {
			const waiting = [sessionStoreReady(manager), sessionStoreReady(manager), sessionStoreReady(manager)];
			control.release();
			await Promise.all(waiting);
			assert.equal(control.opens, 1);
		} finally {
			await manager.getSessionStore().close();
		}
	});

	test("a failed open leaves the session unsaved and says why; the next caller opens it again and saves every entry", async () => {
		control = newControl(1);
		(globalThis as Record<symbol, unknown>)[CONTROL] = control;
		const manager = await startNewSession();
		const states: SessionStoreBindingState[] = [];
		sessionStoreBinding(manager)?.watch((state) => states.push(state));
		try {
			await manager.appendSessionInfo("before the failure");
			control.release();
			await assert.rejects(
				sessionStoreReady(manager),
				(error: unknown) =>
					error instanceof Error &&
					error.name === "StorageUnavailableError" &&
					sessionStoreFailureText(error).includes("ECONNREFUSED 10.0.0.5:5432"),
			);
			assert.equal(manager.isPersisted(), false);
			assert.equal(states.at(-1)?.status, "failed");

			await manager.appendThinkingLevelChange("low");
			await sessionStoreReady(manager);

			assert.equal(control.opens, 2, "only a caller that needs the store opens it again");
			assert.equal(states.at(-1)?.status, "open");
			assert.deepEqual(await savedEntryTypes(manager.getSessionId()), ["session_info", "thinking_level_change"]);
		} finally {
			await manager.getSessionStore().close();
		}
	});

	test("closing a session the store never received says plainly that it was not saved, and why", async () => {
		control = newControl(1);
		(globalThis as Record<symbol, unknown>)[CONTROL] = control;
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const manager = await startNewSession();
		await manager.appendSessionInfo("unsaved work");
		control.release();
		await assert.rejects(sessionStoreReady(manager));
		await manager.getSessionStore().close();
		const printed = errors.mock.calls.map((call) => String(call[0])).join("\n");
		assert.match(printed, /This session was not saved: .*ECONNREFUSED 10\.0\.0\.5:5432/s);
		const written = readdirSync(agentDir, { recursive: true }).map(String);
		assert.deepEqual(
			written.filter((file) => /\.(sqlite|db|jsonl)(-wal|-shm)?$/.test(file)),
			[],
			"nothing is saved anywhere else instead",
		);
	});

	test("closing a session with unsaved entries while its store is still opening waits and saves them", async () => {
		const manager = await startNewSession();
		const sessionId = manager.getSessionId();
		await manager.appendSessionInfo("quick exit");
		const closing = manager.getSessionStore().close();
		control.release();
		await closing;
		assert.deepEqual(await savedEntryTypes(sessionId), ["session_info"]);
	});

	test("a resume still opens the store before the session, as it needs the saved sessions", async () => {
		const first = await startNewSession();
		await first.appendSessionInfo("saved");
		control.release();
		await sessionStoreReady(first);
		const sessionId = first.getSessionId();
		await first.getSessionStore().close();

		const resumed = await startNewSession(["--session", sessionId]);
		try {
			assert.equal(resumed.isPersisted(), true);
			assert.equal(sessionStoreBinding(resumed), undefined);
			assert.deepEqual(
				resumed.getEntries().map((entry) => entry.type),
				["session_info"],
			);
		} finally {
			await resumed.getSessionStore().close();
		}
	});
});

describe("the interactive line that says a session is not saved", () => {
	test("shows the store's error until the store opens, then clears", async () => {
		const statuses: (string | undefined)[] = [];
		const errors: string[] = [];
		let attempts = 0;
		const manager = {
			moved: false,
			async rebindStore() {
				this.moved = true;
			},
			getEntries: () => [],
			getSessionId: () => "01a2a0c4-0000-7000-8000-000000000001",
			getHeader: () => ({ createdAt: "2026-12-08T19:00:00.000Z", cwd: "/work" }),
		};
		const binding = bindSessionStoreLater(manager, {
			open: async () => {
				attempts++;
				if (attempts === 1) throw new Error('password authentication failed for user "atomic_runtime"');
				return countedStore();
			},
		});
		showSessionStoreStatus(
			{
				setExtensionStatus: (key, text) => {
					assert.equal(key, SESSION_NOT_SAVED_STATUS_KEY);
					statuses.push(text);
				},
				showError: (message) => errors.push(message),
			},
			manager,
		);
		await binding.settled();
		await Promise.resolve();
		assert.deepEqual(statuses, ['Session not saved: password authentication failed for user "atomic_runtime"']);
		assert.deepEqual(errors, ['This session is not saved: password authentication failed for user "atomic_runtime"']);

		await binding.ready();
		assert.equal(manager.moved, true);
		assert.deepEqual(statuses.at(-1), undefined);
		assert.equal(statuses.length, 2);
	});
});

/** A session manager stand-in whose move into a store waits until the test lets it finish. */
function controlledManager(entries: { id: string }[] = []) {
	let finishMove!: () => void;
	let moveStarted!: () => void;
	const started = new Promise<void>((resolve) => {
		moveStarted = resolve;
	});
	const manager = {
		moves: 0,
		started,
		finishMove: () => finishMove(),
		async rebindStore() {
			this.moves++;
			moveStarted();
			await new Promise<void>((resolve) => {
				finishMove = resolve;
			});
		},
		getEntries: () => entries,
		getSessionId: () => "01a2a0c4-0000-7000-8000-000000000002",
		getHeader: () => ({ createdAt: "2026-12-08T19:00:00.000Z", cwd: "/work" }),
	};
	return manager;
}

/** A store stand-in that counts its closes and holds no session. */
function countedStore() {
	const store = {
		closes: 0,
		close: async () => void store.closes++,
		readHeader: async () => undefined,
	};
	return store as typeof store & SessionStore;
}

describe("closing a session while its store opens or moves", () => {
	test("a close during a move waits for the move and then closes the store it opened", async () => {
		const manager = controlledManager();
		const store = countedStore();
		const binding = bindSessionStoreLater(manager, { open: async () => store });
		binding.allowMove();
		await manager.started;
		let closed = false;
		const closing = binding.close().then(() => {
			closed = true;
		});
		await new Promise((resolve) => setTimeout(resolve, 10));
		assert.equal(closed, false, "the close waits for the move in progress");
		manager.finishMove();
		await closing;
		assert.equal(store.closes, 1, "the store the move opened is closed, not left open");
	});

	test("a close with nothing unsaved does not wait, and closes a store that opens later without a move", async () => {
		const manager = controlledManager();
		const store = countedStore();
		let open!: () => void;
		const opened = new Promise<void>((resolve) => {
			open = resolve;
		});
		const binding = bindSessionStoreLater(manager, {
			open: async () => {
				await opened;
				return store;
			},
		});
		await binding.close();
		open();
		await binding.settled();
		assert.equal(manager.moves, 0);
		assert.equal(store.closes, 1);
	});

	test("a caller that needs the store after a close starts no new open", async () => {
		let opens = 0;
		const binding = bindSessionStoreLater(controlledManager([{ id: "entry" }]), {
			open: async () => {
				opens++;
				throw new Error("connect ECONNREFUSED 10.0.0.5:5432");
			},
		});
		const closing = binding.close();
		await assert.rejects(binding.ready(), /closed before its store opened/);
		await closing;
		await assert.rejects(binding.ready(), /closed before its store opened/);
		assert.equal(opens, 1);
	});
});

describe("what a turn waits for before its provider request", () => {
	test("only an open in flight, so a session without one takes no extra step", async () => {
		assert.equal(sessionStoreMove({}), undefined, "a session that never had a provisional store");
		const manager = controlledManager();
		const store = countedStore();
		const binding = bindSessionStoreLater(manager, { open: async () => store });
		const waiting = sessionStoreMove(manager);
		assert.ok(waiting instanceof Promise, "an open in flight");
		await manager.started;
		manager.finishMove();
		await waiting;
		assert.equal(binding.state.status, "open");
		assert.equal(sessionStoreMove(manager), undefined, "an open store");
		await binding.close();
	});
});

describe("the store's error as the session shows it", () => {
	test("never shows the user info of a URL, whatever an adapter put in its error", () => {
		const error = new StorageUnavailableError(
			{ adapter: "postgres", location: "postgresql://atomic_runtime:hunter2@db.example.com:5432/atomic" },
			new Error("connect to postgres://atomic_runtime:hunter2@db.example.com:5432/atomic failed"),
		);
		const text = sessionStoreFailureText(error);
		assert.doesNotMatch(text, /hunter2/);
		assert.match(text, /db\.example\.com:5432\/atomic/);
	});
});

describe("a project's own storage setting that takes the session from a store that failed", () => {
	test("ends the startup move: no unsaved report, no stale line, and callers that need the store go on", async () => {
		control = newControl(1);
		(globalThis as Record<symbol, unknown>)[CONTROL] = control;
		const errors = vi.spyOn(console, "error").mockImplementation(() => {});
		const manager = await startNewSession();
		const states: SessionStoreBindingState[] = [];
		sessionStoreBinding(manager)?.watch((state) => states.push(state));
		const startupStore = manager.getSessionStore();
		control.release();
		await assert.rejects(sessionStoreReady(manager));

		const projectStore = join(root, "project-store.sqlite");
		const moved = await refreshSessionStorage(manager, parseArgs([]), SettingsManager.inMemory(), {
			kind: "sqlite",
			path: projectStore,
		});
		try {
			assert.ok(moved, "the project's store took the session");
			assert.equal(manager.getSessionStore(), moved);
			assert.equal(states.at(-1)?.status, "retired");
			await sessionStoreReady(manager);
			await startupStore.close();
			assert.equal(control.opens, 1, "the failed store is not opened again");
			assert.doesNotMatch(errors.mock.calls.map((call) => String(call[0])).join("\n"), /not saved/);
		} finally {
			await moved?.close();
		}
	});
});

describe("a record that a failed move wrote", () => {
	test("stays: the next move fails on it, and nothing is deleted", async () => {
		const deleted: string[] = [];
		const store = Object.assign(countedStore(), { delete: async (id: string) => void deleted.push(id) });
		let attempts = 0;
		const binding = bindSessionStoreLater(
			{
				async rebindStore() {
					attempts++;
					throw new Error(
						attempts === 1 ? "readback failed after the record was written" : "Session already exists",
					);
				},
				getEntries: () => [{ id: "a" }],
				getSessionId: () => "01a2a0c4-0000-7000-8000-000000000003",
			},
			{ open: async () => store },
		);
		await assert.rejects(binding.ready(), /readback failed/);
		await assert.rejects(binding.ready(), /already exists/);
		assert.deepEqual(deleted, []);
	});
});

describe("errors the session shows for a store that failed", () => {
	test("never show a URL's user info, from a frozen error or a thrown string, and leave the error itself alone", async () => {
		const frozen = Object.freeze(
			new Error("connect to postgres://atomic_runtime:hunter2@db.example.com:5432/atomic failed"),
		);
		const fromError = bindSessionStoreLater(controlledManager([{ id: "a" }]), {
			open: async () => {
				throw frozen;
			},
		});
		await assert.rejects(fromError.ready(), (error: unknown) => {
			assert.ok(error instanceof Error);
			assert.doesNotMatch(error.message, /hunter2/);
			assert.match(error.message, /db\.example\.com:5432\/atomic failed/);
			return true;
		});
		assert.match(frozen.message, /hunter2/, "the adapter's own error is not changed");

		const fromString = bindSessionStoreLater(controlledManager([{ id: "a" }]), {
			open: async () => {
				throw "postgres://atomic_runtime:hunter2@db.example.com/atomic refused";
			},
		});
		await assert.rejects(fromString.ready(), (error: unknown) => {
			assert.ok(error instanceof Error);
			assert.doesNotMatch(error.message, /hunter2/);
			return true;
		});
	});

	test("carry no terminal control sequence in their message or name, because /resume shows the message as it is", async () => {
		const styled = new Error(
			"connect failed \u001b]8;;https://evil.example\u0007click\u001b]8;;\u0007 \u001b[2J\u202eoops",
		);
		styled.name = "Adapter\u001b[31mError";
		const binding = bindSessionStoreLater(controlledManager([{ id: "a" }]), {
			open: async () => {
				throw styled;
			},
		});
		await assert.rejects(binding.ready(), (error: unknown) => {
			assert.ok(error instanceof Error);
			assert.equal(error.message, "connect failed click <U+202E>oops");
			assert.equal(error.name, "AdapterError");
			return true;
		});
		const state = binding.state;
		assert.equal(state.status, "failed");
		assert.equal((state as { error: Error }).error.message, "connect failed click <U+202E>oops");
	});

	test("show no URL's user info that a removed control character hid, in the message or the name", async () => {
		const hidden = new Error("connect to postgres://atomic_runtime\u000b:hunter2@db.example.com:5432/atomic failed");
		hidden.name = "postgres://atomic_runtime\u000b:hunter2@db.example.com";
		const binding = bindSessionStoreLater(controlledManager([{ id: "a" }]), {
			open: async () => {
				throw hidden;
			},
		});
		await assert.rejects(binding.ready(), (error: unknown) => {
			assert.ok(error instanceof Error);
			assert.doesNotMatch(error.message, /hunter2/);
			assert.match(error.message, /db\.example\.com:5432\/atomic failed/);
			assert.doesNotMatch(error.name, /hunter2/);
			return true;
		});
		assert.doesNotMatch(sessionStoreFailureText(hidden), /hunter2/);
	});

	test("still mark the session unsaved and report it at close when the adapter's error cannot be read", async () => {
		const unreadable = new Error("never read");
		Object.defineProperty(unreadable, "message", {
			get() {
				throw new Error("the message cannot be read");
			},
		});
		const unsaved: unknown[] = [];
		const binding = bindSessionStoreLater(controlledManager([{ id: "a" }]), {
			open: async () => {
				throw unreadable;
			},
			onUnsaved: (error) => unsaved.push(error),
		});
		await assert.rejects(binding.ready(), /^Error: The store failed with an error that Atomic cannot show$/);
		assert.equal(binding.state.status, "failed");
		await binding.close();
		assert.equal(unsaved.length, 1);
		assert.equal((unsaved[0] as Error).message, "The store failed with an error that Atomic cannot show");
	});
});

describe("a project move while the startup move is still making its open mark", () => {
	test("keeps the session in the project's store: the startup move writes nothing and ends", async () => {
		const provisional = new MemorySessionStore();
		const selected = new MemorySessionStore();
		const writtenToSelected: string[] = [];
		const create = selected.create.bind(selected);
		selected.create = async (header, entries) => {
			writtenToSelected.push(header.id);
			return create(header, entries);
		};
		const project = new MemorySessionStore();
		const manager = await SessionManager.create(provisional, cwd);
		await manager.appendSessionInfo("before the moves");
		let markMade!: () => void;
		const marking = new Promise<void>((resolve) => {
			markMade = resolve;
		});
		let marked = false;
		const binding = bindSessionStoreLater(manager, {
			open: async () => selected,
			holdOpen: async () => {
				marked = true;
				await marking;
				return async () => {
					marked = false;
				};
			},
		});
		binding.allowMove();
		while (!marked) await new Promise((resolve) => setTimeout(resolve, 5));

		const release = binding.holdMoves();
		const left = await manager.rebindStore(project, true);
		await binding.retire();
		release();
		markMade();
		await binding.settled();

		assert.equal(left, provisional, "the project move replaced the provisional store");
		assert.equal(manager.getSessionStore(), project, "the startup move never takes the session back");
		assert.deepEqual(writtenToSelected, [], "nothing was written to the startup store");
		assert.equal(marked, false, "the startup move's open mark is removed");
		assert.equal(binding.state.status, "retired");
	});
});

describe("the session's open mark in the store it moves to", () => {
	test("is made before the move, and kept until the session closes", async () => {
		const steps: string[] = [];
		const manager = {
			async rebindStore() {
				steps.push("move");
			},
			getEntries: () => [],
			getSessionId: () => "01a2a0c4-0000-7000-8000-000000000004",
			getHeader: () => ({ createdAt: "2026-12-08T19:00:00.000Z", cwd: "/work" }),
		};
		const binding = bindSessionStoreLater(manager, {
			open: async () => countedStore(),
			holdOpen: async () => {
				steps.push("mark");
				return async () => void steps.push("unmark");
			},
		});
		await binding.ready();
		assert.deepEqual(steps, ["mark", "move"]);
		await binding.close();
		assert.deepEqual(steps, ["mark", "move", "unmark"]);
	});

	test("a mark that cannot be made fails the move, before the session's record is written", async () => {
		const store = countedStore();
		const manager = controlledManager();
		const binding = bindSessionStoreLater(manager, {
			open: async () => store,
			holdOpen: async () => {
				throw new Error("could not mark the session open");
			},
		});
		await assert.rejects(binding.ready(), /could not mark/);
		assert.equal(manager.moves, 0);
		assert.equal(store.closes, 1);
	});
});

describe("the in-memory store a new session starts on", () => {
	test("keeps released history in memory, never in files of the agent folder", async () => {
		const manager = await startNewSession();
		try {
			const store = manager.getSessionStore();
			const childId = "01a2a0c4-0000-7000-8000-000000000005";
			await store.create({ id: childId, version: 3, createdAt: new Date().toISOString(), cwd }, []);
			await store.releaseSession?.(childId);
			const written = readdirSync(agentDir, { recursive: true }).map(String);
			assert.deepEqual(
				written.filter((file) => file.includes("released-history")),
				[],
			);
		} finally {
			control.release();
			await manager.getSessionStore().close();
		}
	});
});

describe("a project's own storage setting that takes the session while the startup store still opens", () => {
	test("moves the session without waiting for the startup store, which closes once it opens", async () => {
		const manager = await startNewSession();
		const projectStore = join(root, "project-store.sqlite");
		const moved = await refreshSessionStorage(manager, parseArgs([]), SettingsManager.inMemory(), {
			kind: "sqlite",
			path: projectStore,
		});
		try {
			assert.ok(moved, "the project's store took the session while the startup store was still opening");
			assert.equal(manager.getSessionStore(), moved);
			control.release();
			// The startup store opens and closes again in the background; its files stay open until it does.
			for (let waited = 0; control.closes === 0; waited += 10) {
				assert.ok(waited < 10_000, "the startup store closes once it opens");
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
			assert.equal(manager.getSessionStore(), moved, "the startup store never takes the session");
		} finally {
			await moved?.close();
		}
	});
});
