import assert from "node:assert/strict";
import { join } from "node:path";
import { inspect } from "node:util";
import { test, vi } from "vitest";
import { parseArgs } from "../../packages/coding-agent/src/cli/args.js";
import * as sessionPicker from "../../packages/coding-agent/src/cli/session-picker.js";
import { SessionManager } from "../../packages/coding-agent/src/core/session-manager.js";
import {
	canIsolateSessionStore,
	resolveSessionStore,
	type SessionStorageOptions,
	selectSessionSetting,
	selectSessionStorage,
} from "../../packages/coding-agent/src/core/session-storage.js";
import { SettingsManager } from "../../packages/coding-agent/src/core/settings-manager.js";
import { InMemorySettingsStorage } from "../../packages/coding-agent/src/core/settings-storage.js";
import { StorageConfigError, StorageUnavailableError } from "../../packages/coding-agent/src/core/storage/errors.js";
import {
	StorageUnavailableError as JsonlStorageUnavailableError,
	SessionExistsError,
} from "../../packages/coding-agent/src/core/storage/session/errors.js";
import { MemorySessionStore } from "../../packages/coding-agent/src/core/storage/session/memory-session-store.js";
import { createSqliteDatabase } from "../../packages/coding-agent/src/core/storage/sqlite-facade.js";
import { createSessionManager, refreshSessionStorage } from "../../packages/coding-agent/src/main-session.js";

import {
	fileExists,
	makeTempDirectory,
	moduleDir,
	readText,
	removeTempDirectory,
	writeFileEnsuringDir,
} from "../helpers/runtime.js";

test("SessionManager defaults to the journal SQLite file", async () => {
	const root = makeTempDirectory("session-selection-");
	const previous = process.env.ATOMIC_CODING_AGENT_DIR;
	process.env.ATOMIC_CODING_AGENT_DIR = join(root, "agent");
	try {
		const manager = await SessionManager.create(root);
		try {
			assert.deepEqual(manager.getSessionStore().descriptor, {
				adapter: "node-sqlite",
				location: join(root, "agent", "workflows", "journal.sqlite"),
			});
		} finally {
			await manager.getSessionStore().close();
		}
	} finally {
		if (previous === undefined) delete process.env.ATOMIC_CODING_AGENT_DIR;
		else process.env.ATOMIC_CODING_AGENT_DIR = previous;
		removeTempDirectory(root);
	}
});

test("session selection honors SDK, CLI, environment, domain and shared settings in order", async () => {
	const root = makeTempDirectory("session-precedence-");
	const previous = process.env.ATOMIC_CODING_AGENT_SESSION_DIR;
	const agentDir = join(root, "agent");
	const settings = { sessions: { storage: { path: "sessions.sqlite" } }, storage: { path: "shared.sqlite" } };
	try {
		process.env.ATOMIC_CODING_AGENT_SESSION_DIR = "environment";
		const supplied = new MemorySessionStore();
		assert.equal(
			await resolveSessionStore(root, { agentDir, settings, sessionStore: supplied, noSession: true }),
			supplied,
		);
		assert.equal(canIsolateSessionStore(supplied), false);
		const sdk = { kind: "memory" } as const;
		assert.equal(selectSessionStorage(root, { agentDir, settings, sessionStore: sdk, sessionDir: "cli" }), sdk);
		const sdkMemory = await resolveSessionStore(root, { agentDir, settings, sessionStore: sdk, noSession: true });
		assert.equal(canIsolateSessionStore(sdkMemory), false);
		await sdkMemory.close();
		assert.deepEqual(selectSessionStorage(root, { agentDir, settings, noSession: true, sessionDir: "cli" }), {
			kind: "memory",
		});
		assert.deepEqual(selectSessionStorage(root, { agentDir, settings, sessionDir: "cli" }), {
			kind: "jsonl",
			dir: join(root, "cli"),
		});
		assert.deepEqual(selectSessionStorage(root, { agentDir, settings }), {
			kind: "jsonl",
			dir: join(root, "environment"),
		});
		process.env.ATOMIC_CODING_AGENT_SESSION_DIR = "";
		assert.deepEqual(selectSessionStorage(root, { agentDir, settings }), {
			kind: "sqlite",
			path: join(agentDir, "sessions.sqlite"),
		});
		assert.deepEqual(selectSessionStorage(root, { agentDir, settings: { storage: settings.storage } }), {
			kind: "sqlite",
			path: join(agentDir, "shared.sqlite"),
		});
		assert.deepEqual(selectSessionStorage(root, { agentDir, settings: {} }), {
			kind: "sqlite",
			path: join(agentDir, "workflows", "journal.sqlite"),
		});
		const memory = await createSessionManager(
			parseArgs(["--no-session"]),
			root,
			"ignored",
			SettingsManager.inMemory({ sessions: { storage: { path: join(root, "forbidden.sqlite") } } }),
		);
		assert.equal(memory.isPersisted(), false);
		assert.deepEqual(memory.getSessionStore().descriptor, { adapter: "memory", location: ":memory:" });
		await memory.appendSessionInfo("unsaved isolated session");
		assert.equal(canIsolateSessionStore(memory.getSessionStore()), true);
		assert.equal(await fileExists(join(root, "ignored")), false);
		assert.equal(await fileExists(join(root, "forbidden.sqlite")), false);
		await memory.getSessionStore().close();
		await supplied.close();
	} finally {
		if (previous === undefined) delete process.env.ATOMIC_CODING_AGENT_SESSION_DIR;
		else process.env.ATOMIC_CODING_AGENT_SESSION_DIR = previous;
		removeTempDirectory(root);
	}
});

test("nearer session and shared storage settings replace the complete selection", () => {
	const storage = new InMemorySettingsStorage();
	storage.withLock("global", () =>
		JSON.stringify({
			sessions: {
				storage: { adapter: "global", options: { retained: "no" }, secrets: { token: { env: "TOKEN" } } },
			},
			storage: { adapter: "global", prefix: "global_" },
		}),
	);
	storage.withLock("project", () =>
		JSON.stringify({
			sessions: { storage: { memory: true } },
			storage: { path: "project.sqlite" },
		}),
	);
	const settings = SettingsManager.fromStorage(storage).getSettings();
	assert.deepEqual(settings.sessions, { storage: { memory: true } });
	assert.deepEqual(settings.storage, { path: "project.sqlite" });
});

test("a configuration error the store's database reports is named for the selection and keeps its fix, redacted (#8016)", async () => {
	const root = makeTempDirectory("session-config-hint-");
	try {
		// A database whose every statement the server refuses for a privilege the role lacks, as PostgreSQL's adapter
		// reports it: its hint quotes the server's message, here with the password the driver redacts. The adapter takes
		// the facade and the error class this test loaded, so they are the same classes.
		const fixture = globalThis as { atomic8016?: unknown };
		fixture.atomic8016 = { StorageConfigError, createSqliteDatabase };
		const adapter = join(root, "refusing-adapter.mjs");
		await writeFileEnsuringDir(
			adapter,
			`const { StorageConfigError, createSqliteDatabase } = globalThis.atomic8016;
const denied = "must be owner of table atomic_open (fixture-password)";
const refuse = () => {
	throw Object.defineProperty(
		new StorageConfigError("sdk", "privileges", "missing-privilege", \`\${denied}. Run \\\`atomic storage migrate\\\` as the owner role, then start again.\`),
		"cause",
		{ value: Object.assign(new Error(denied), { code: "42501" }) },
	);
};
export default {
	atomicStorageAdapter: 1,
	openDatabase() {
		return createSqliteDatabase({
			descriptor: { adapter: "refusing", location: "db.example.com" },
			redact: (text) => text.replaceAll("fixture-password", "[redacted]"),
			execute: refuse,
			executeMultiple: refuse,
			beginTransaction: () => ({ execute: refuse, executeMultiple: refuse, commit() {}, rollback() {} }),
			close() {},
		});
	},
};
`,
		);
		await assert.rejects(
			resolveSessionStore(root, { agentDir: join(root, "agent"), settings: { sessions: { storage: { adapter } } } }),
			(error: Error) => {
				assert.ok(error instanceof StorageConfigError, String(error));
				assert.deepEqual(
					[error.source, error.field, error.reason],
					["settings", "sessions.storage", "missing-privilege"],
				);
				assert.equal(
					error.message,
					"Invalid storage configuration: sessions.storage (missing-privilege). must be owner of table atomic_open ([redacted]). Run `atomic storage migrate` as the owner role, then start again.",
				);
				assert.equal(
					(error.cause as Error).message,
					"Invalid storage configuration: privileges (missing-privilege). must be owner of table atomic_open ([redacted]). Run `atomic storage migrate` as the owner role, then start again.",
				);
				assert.doesNotMatch(inspect(error, { depth: null }), /fixture-password/);
				return true;
			},
		);
	} finally {
		delete (globalThis as { atomic8016?: unknown }).atomic8016;
		removeTempDirectory(root);
	}
});

test("invalid selected session configuration raises StorageConfigError with its origin", async () => {
	const root = makeTempDirectory("session-invalid-");
	const previous = process.env.ATOMIC_CODING_AGENT_SESSION_DIR;
	delete process.env.ATOMIC_CODING_AGENT_SESSION_DIR;
	try {
		assert.throws(
			() => parseArgs(["--session-dir"]),
			(error: Error) => {
				assert.ok(error instanceof StorageConfigError);
				assert.equal(error.source, "cli");
				assert.equal(error.field, "--session-dir");
				assert.equal(error.reason, "directory-required");
				return true;
			},
		);
		const invalid: readonly [SessionStorageOptions, string, string, string][] = [
			[{ sessionStore: { kind: "bad" } as never }, "sdk", "sessionStore", "invalid-kind"],
			[{ sessionDir: null as never }, "cli", "--session-dir", "invalid-dir"],
			[
				{ settings: { sessions: { storage: { dir: "x", path: "y" } as never } } },
				"settings",
				"sessions.storage",
				"invalid-selection",
			],
			[{ settings: { sessions: { storage: null as never } } }, "settings", "sessions.storage", "invalid-selection"],
			[{ settings: { storage: { adapter: false } as never } }, "settings", "storage", "invalid-selection"],
		];
		for (const [options, source, field, reason] of invalid) {
			await assert.rejects(resolveSessionStore(root, options), (error: Error) => {
				assert.ok(error instanceof StorageConfigError);
				assert.equal(error.source, source);
				assert.equal(error.field, field);
				assert.equal(error.reason, reason);
				return true;
			});
		}
		process.env.ATOMIC_CODING_AGENT_SESSION_DIR = "file://%";
		await assert.rejects(resolveSessionStore(root), (error: Error) => {
			assert.ok(error instanceof StorageConfigError);
			assert.equal(error.source, "env");
			assert.equal(error.field, "ATOMIC_CODING_AGENT_SESSION_DIR");
			assert.equal(error.reason, "invalid-path");
			return true;
		});
	} finally {
		delete process.env.ATOMIC_CODING_AGENT_SESSION_DIR;
		if (previous !== undefined) process.env.ATOMIC_CODING_AGENT_SESSION_DIR = previous;
		removeTempDirectory(root);
	}
});

test("sessions open, fork and resume in the default database (#4325)", async () => {
	const root = makeTempDirectory("session-shared-");
	const previous = process.env.ATOMIC_CODING_AGENT_DIR;
	process.env.ATOMIC_CODING_AGENT_DIR = join(root, "agent");
	const managers: SessionManager[] = [];
	try {
		const first = await SessionManager.create(root);
		managers.push(first);
		await first.appendSessionInfo("persistent session");
		assert.equal((await first.getSessionStore().load(first.getSessionId())).entries.length, 1);
		assert.equal((await SessionManager.list(root))[0]?.name, "persistent session");
		assert.equal((await SessionManager.listAll())[0]?.id, first.getSessionId());
		assert.equal(await SessionManager.findById(root, first.getSessionId()), first.getSessionId());
		const recent = await SessionManager.continueRecent(root);
		managers.push(recent);
		assert.equal(recent.getSessionId(), first.getSessionId());
		const cli = await createSessionManager(
			parseArgs(["--session", first.getSessionId()]),
			root,
			undefined,
			SettingsManager.inMemory(),
		);
		managers.push(cli);
		assert.equal(cli.getSessionId(), first.getSessionId());
		const fork = await first.forkTo(root);
		managers.push(fork);
		assert.equal(fork.getSessionStore().descriptor.location, first.getSessionStore().descriptor.location);
		const foreignFork = await first.forkTo(join(root, "other"));
		managers.push(foreignFork);
		const [foreignInfo] = await SessionManager.list(join(root, "other"));
		assert.equal(Object.hasOwn(foreignInfo, "parentSessionPath"), false);
		await first.getSessionStore().close();
	} finally {
		for (const manager of managers) await manager.getSessionStore().close();
		if (previous === undefined) delete process.env.ATOMIC_CODING_AGENT_DIR;
		else process.env.ATOMIC_CODING_AGENT_DIR = previous;
		removeTempDirectory(root);
	}
});

test("configured session adapters share their database across session-store acquisitions", async () => {
	const root = makeTempDirectory("session-adapter-");
	const previous = process.env.ATOMIC_CODING_AGENT_DIR;
	process.env.ATOMIC_CODING_AGENT_DIR = join(root, "agent");
	const lifecycle = join(root, "lifecycle.txt");
	const settings = {
		storage: {
			adapter: join(moduleDir(import.meta.url), "../fixtures/storage-adapter.ts"),
			options: { path: join(root, "shared.sqlite"), lifecycle },
		},
	};
	try {
		const sessions = await resolveSessionStore(root, { settings });
		const second = await resolveSessionStore(root, { settings });
		assert.equal(await readText(lifecycle), "open\n");
		await sessions.close();
		assert.equal(await readText(lifecycle), "open\n");
		await second.close();
		assert.equal(await readText(lifecycle), "open\nclose\n");
	} finally {
		if (previous === undefined) delete process.env.ATOMIC_CODING_AGENT_DIR;
		else process.env.ATOMIC_CODING_AGENT_DIR = previous;
		removeTempDirectory(root);
	}
});

test("failed session selection never falls back from persistent storage", async () => {
	const root = makeTempDirectory("session-failure-");
	const obstacle = join(root, "file");
	await writeFileEnsuringDir(obstacle, "not a directory");
	try {
		for (const sessionStore of [
			{ kind: "sqlite", path: join(obstacle, "sessions.sqlite") },
			{ kind: "jsonl", dir: join(obstacle, "sessions") },
		] as const) {
			await assert.rejects(
				resolveSessionStore(root, { sessionStore }),
				sessionStore.kind === "jsonl" ? JsonlStorageUnavailableError : StorageUnavailableError,
			);
		}
	} finally {
		removeTempDirectory(root);
	}
});

test("default import and fork factories persist in SQLite without creating extra sessions", async () => {
	const root = makeTempDirectory("session-import-");
	const previous = process.env.ATOMIC_CODING_AGENT_DIR;
	process.env.ATOMIC_CODING_AGENT_DIR = join(root, "agent");
	const managers: SessionManager[] = [];
	try {
		const source = await SessionManager.create(root, join(root, "jsonl"));
		managers.push(source);
		await source.appendSessionInfo("imported");
		const imported = await SessionManager.importFromJsonl(source.getSessionFile()!, root);
		managers.push(imported);
		assert.equal(imported.getSessionStore().descriptor.adapter, "node-sqlite");
		assert.equal((await SessionManager.list(root)).length, 1);
		const forked = await SessionManager.forkFrom(source.getSessionFile()!, root);
		managers.push(forked);
		assert.equal(forked.getSessionStore().descriptor.adapter, "node-sqlite");
		assert.equal(forked.getSessionStore().descriptor.location, imported.getSessionStore().descriptor.location);
		assert.equal((await SessionManager.list(root)).length, 2);
		const secondSource = await SessionManager.create(root, join(root, "jsonl"));
		managers.push(secondSource);
		const cliImport = await createSessionManager(
			parseArgs(["--import", secondSource.getSessionFile()!]),
			root,
			undefined,
			SettingsManager.inMemory(),
		);
		managers.push(cliImport);
		assert.equal(cliImport.getSessionId(), secondSource.getSessionId());
		assert.equal((await SessionManager.list(root)).length, 3);
	} finally {
		for (const manager of managers) await manager.getSessionStore().close();
		if (previous === undefined) delete process.env.ATOMIC_CODING_AGENT_DIR;
		else process.env.ATOMIC_CODING_AGENT_DIR = previous;
		removeTempDirectory(root);
	}
});

test("failed implicit creation releases its acquisition without closing a borrowed store", async () => {
	const root = makeTempDirectory("session-failed-create-");
	const previous = process.env.ATOMIC_CODING_AGENT_DIR;
	process.env.ATOMIC_CODING_AGENT_DIR = join(root, "agent");
	const lifecycle = join(root, "lifecycle.txt");
	try {
		await writeFileEnsuringDir(
			join(root, "agent", "settings.json"),
			JSON.stringify({
				sessions: {
					storage: {
						adapter: join(moduleDir(import.meta.url), "../fixtures/storage-adapter.ts"),
						options: { path: join(root, "sessions.sqlite"), lifecycle },
					},
				},
			}),
		);
		const first = await SessionManager.create(root, undefined, { id: "existing" });
		const store = first.getSessionStore();
		try {
			await assert.rejects(SessionManager.create(root, undefined, { id: "existing" }), SessionExistsError);
			const source = await SessionManager.create(root, join(root, "source"), { id: "existing" });
			try {
				await assert.rejects(first.forkTo(root, undefined, { id: "existing" }), SessionExistsError);
				await assert.rejects(SessionManager.importFromJsonl(source.getSessionFile()!, root), SessionExistsError);
				await assert.rejects(
					SessionManager.forkFrom(source.getSessionFile()!, root, undefined, { id: "existing" }),
					SessionExistsError,
				);
				await assert.rejects(first.forkTo(root, store, { id: "existing" }), SessionExistsError);
				await assert.rejects(
					SessionManager.importFromJsonl(source.getSessionFile()!, root, store),
					SessionExistsError,
				);
			} finally {
				await source.getSessionStore().close();
			}
			await assert.rejects(SessionManager.create(store, root, { id: "existing" }), SessionExistsError);
			assert.equal((await store.load("existing")).header.id, "existing");
		} finally {
			await store.close();
		}
		assert.equal(await readText(lifecycle), "open\nclose\n");
	} finally {
		if (previous === undefined) delete process.env.ATOMIC_CODING_AGENT_DIR;
		else process.env.ATOMIC_CODING_AGENT_DIR = previous;
		removeTempDirectory(root);
	}
});

test("failed implicit continuation releases its store and preserves borrowed store errors", async () => {
	const root = makeTempDirectory("session-failed-continue-");
	const previous = process.env.ATOMIC_CODING_AGENT_DIR;
	process.env.ATOMIC_CODING_AGENT_DIR = join(root, "agent");
	const lifecycle = join(root, "lifecycle.txt");
	try {
		await writeFileEnsuringDir(
			join(root, "agent", "settings.json"),
			JSON.stringify({
				sessions: {
					storage: {
						adapter: join(moduleDir(import.meta.url), "../fixtures/session-factory-failure-adapter.ts"),
						options: { lifecycle },
					},
				},
			}),
		);
		await assert.rejects(SessionManager.continueRecent(root), TypeError);
		assert.equal(await readText(lifecycle), "open\nclose\n");
		const supplied = new MemorySessionStore();
		const failure = new JsonlStorageUnavailableError(supplied.descriptor, new Error("recent"));
		supplied.findMostRecent = async () => {
			throw failure;
		};
		try {
			await assert.rejects(SessionManager.continueRecent(supplied, root), (error: Error) => error === failure);
			assert.equal(await supplied.readHeader("missing"), undefined);
		} finally {
			await supplied.close();
		}
	} finally {
		if (previous === undefined) delete process.env.ATOMIC_CODING_AGENT_DIR;
		else process.env.ATOMIC_CODING_AGENT_DIR = previous;
		removeTempDirectory(root);
	}
});

test("higher-priority session selections ignore malformed losing values", () => {
	const root = makeTempDirectory("session-losing-source-");
	const previous = process.env.ATOMIC_CODING_AGENT_SESSION_DIR;
	try {
		delete process.env.ATOMIC_CODING_AGENT_SESSION_DIR;
		assert.deepEqual(
			selectSessionStorage(root, { noSession: true, settings: { sessions: { storage: null as never } } }),
			{ kind: "memory" },
		);
		assert.deepEqual(
			selectSessionStorage(root, {
				settings: { sessions: { storage: { memory: true } }, storage: { path: 42 as never } },
			}),
			{ kind: "memory" },
		);
		process.env.ATOMIC_CODING_AGENT_SESSION_DIR = "file://%";
		assert.deepEqual(selectSessionStorage(root, { sessionDir: "chosen" }), {
			kind: "jsonl",
			dir: join(root, "chosen"),
		});
	} finally {
		if (previous === undefined) delete process.env.ATOMIC_CODING_AGENT_SESSION_DIR;
		else process.env.ATOMIC_CODING_AGENT_SESSION_DIR = previous;
		removeTempDirectory(root);
	}
});

test("reopened conversations keep their selected store across project settings refreshes", async () => {
	const root = makeTempDirectory("session-refresh-existing-");
	const originalSettings = SettingsManager.inMemory({
		sessions: { storage: { path: join(root, "original.sqlite") } },
	});
	const projectSettings = SettingsManager.inMemory({ sessions: { storage: { path: join(root, "project.sqlite") } } });
	const source = await resolveSessionStore(root, { settings: originalSettings.getSettings() });
	const destination = await resolveSessionStore(root, { settings: projectSettings.getSettings() });
	// Replace terminal input only; listing, opening, refreshing and writes use the real stores.
	const picker = vi.spyOn(sessionPicker, "selectSession").mockImplementation(async (_local, all) => {
		const [selected] = await all();
		assert.ok(selected);
		return selected;
	});
	try {
		const initial = await SessionManager.create(source, root, { id: "selected-conversation" });
		for (const flags of [
			["--resume"],
			["--session", initial.getSessionId()],
			["--session-id", initial.getSessionId()],
			["--continue"],
		]) {
			const parsed = parseArgs(flags);
			for (let attempt = 0; attempt < 2; attempt++) {
				const manager = await createSessionManager(
					parsed,
					parsed.resume ? join(root, "..") : root,
					undefined,
					originalSettings,
				);
				try {
					assert.equal(manager.getCwd(), root);
					assert.equal(await refreshSessionStorage(manager, parsed, projectSettings), undefined);
					await manager.appendSessionInfo(`continued ${attempt}`);
					const last = (await source.load(initial.getSessionId())).entries.at(-1);
					assert.equal(last?.type, "session_info");
					if (last?.type === "session_info") assert.equal(last.name, `continued ${attempt}`);
					assert.equal(await destination.readHeader(initial.getSessionId()), undefined);
				} finally {
					await manager.getSessionStore().close();
				}
			}
		}
	} finally {
		picker.mockRestore();
		await source.close();
		await destination.close();
		removeTempDirectory(root);
	}
});

test("a provisional conversation stops being movable after its first write", async () => {
	const root = makeTempDirectory("session-refresh-written-");
	const originalSettings = SettingsManager.inMemory({
		sessions: { storage: { path: join(root, "original.sqlite") } },
	});
	const projectSettings = SettingsManager.inMemory({ sessions: { storage: { path: join(root, "project.sqlite") } } });
	const parsed = parseArgs([]);
	const manager = await createSessionManager(parsed, root, undefined, originalSettings);
	const original = manager.getSessionStore();
	try {
		await manager.appendSessionInfo("already written");
		assert.equal(await refreshSessionStorage(manager, parsed, projectSettings), undefined);
		assert.equal(manager.getSessionStore(), original);
		const last = (await original.load(manager.getSessionId())).entries.at(-1);
		assert.equal(last?.type, "session_info");
		if (last?.type === "session_info") assert.equal(last.name, "already written");
	} finally {
		await manager.getSessionStore().close();
		removeTempDirectory(root);
	}
});

test("selected JSONL stores upgrade older conversations in place without rebinding them", async () => {
	const root = makeTempDirectory("selected-jsonl-upgrade-");
	const directory = join(root, "selected");
	const path = join(directory, "older.jsonl");
	const id = "selected-older-conversation";
	const content = `${[
		{ type: "session", version: 3, id, cwd: root, timestamp: "2025-08-01T10:00:00.000Z" },
		{
			type: "message",
			id: "first",
			parentId: null,
			timestamp: "2025-08-01T10:00:01.000Z",
			message: { role: "user", content: "keep this history", timestamp: 1754042401000 },
		},
	]
		.map((line) => JSON.stringify(line))
		.join("\n")}\n`;
	await writeFileEnsuringDir(path, content);
	const originalSettings = SettingsManager.inMemory({ sessions: { storage: { dir: directory } } });
	const projectSettings = SettingsManager.inMemory({ sessions: { storage: { path: join(root, "project.sqlite") } } });
	const source = await resolveSessionStore(root, { settings: originalSettings.getSettings() });
	const destination = await resolveSessionStore(root, { settings: projectSettings.getSettings() });
	try {
		assert.equal((await source.readHeader(id))?.id, id);
		assert.equal((await SessionManager.list(root, source)).length, 1);
		assert.equal(await readText(path), content, "header lookup and listing must not persist the upgrade");
		const parsed = parseArgs(["--session-id", id]);
		for (let attempt = 0; attempt < 2; attempt++) {
			const manager = await createSessionManager(parsed, root, undefined, originalSettings);
			try {
				assert.equal(manager.getHeader()?.version, 4);
				const header: { version: number } = JSON.parse((await readText(path)).split("\n")[0]!);
				assert.equal(header.version, 4, "opening must persist the upgraded header");
				assert.equal(await refreshSessionStorage(manager, parsed, projectSettings), undefined);
				await manager.appendSessionInfo(`continued ${attempt}`);
				assert.equal(await destination.readHeader(id), undefined);
				const snapshot = await source.load(id);
				assert.equal(snapshot.entries[0]?.type, "message");
				const last = snapshot.entries.at(-1);
				assert.equal(last?.type, "session_info");
				if (last?.type === "session_info") assert.equal(last.name, `continued ${attempt}`);
			} finally {
				await manager.getSessionStore().close();
			}
		}
	} finally {
		await source.close();
		await destination.close();
		removeTempDirectory(root);
	}
});

test("a sessions setting resolves against the Atomic home, defaults by its field, and names that setting when it fails (#4320)", async () => {
	const root = makeTempDirectory("session-setting-");
	const agentDir = join(root, "agent");
	try {
		assert.deepEqual(selectSessionSetting({ dir: "sessions" }, "sessions.storage", agentDir), {
			kind: "jsonl",
			dir: join(agentDir, "sessions"),
		});
		assert.deepEqual(selectSessionSetting({ path: "mine.sqlite", prefix: "me_" }, "sessions.storage", agentDir), {
			kind: "sqlite",
			path: join(agentDir, "mine.sqlite"),
			prefix: "me_",
		});
		assert.deepEqual(selectSessionSetting({ prefix: "t_" }, "storage", agentDir), {
			kind: "sqlite",
			path: join(agentDir, "storage.sqlite"),
			prefix: "t_",
		});
		assert.deepEqual(selectSessionSetting({ prefix: "t_" }, "sessions.storage", agentDir), {
			kind: "sqlite",
			path: join(agentDir, "workflows", "journal.sqlite"),
			prefix: "t_",
		});
		const invalid: [object, "sessions.storage" | "storage", string][] = [
			[{ dir: "file://%" }, "sessions.storage", "invalid-path"],
			[{ path: "file://%" }, "storage", "invalid-path"],
			[{ adapter: "" }, "sessions.storage", "invalid-selection"],
			[{ dir: "sessions" }, "storage", "invalid-selection"],
			[{ path: 7 }, "sessions.storage", "invalid-selection"],
		];
		for (const [value, field, reason] of invalid) {
			assert.throws(
				() => selectSessionSetting(value as never, field, agentDir),
				(error: Error) =>
					error instanceof StorageConfigError &&
					error.source === "settings" &&
					error.field === field &&
					error.reason === reason,
				JSON.stringify(value),
			);
		}

		const adapter = join(root, "adapter.mjs");
		await writeFileEnsuringDir(adapter, "export default { atomicStorageAdapter: 1, openDatabase() {} };\n");
		vi.stubEnv("TEAM_4320_UNSET", undefined as never);
		await assert.rejects(
			resolveSessionStore(root, {
				agentDir,
				settings: { sessions: { storage: { adapter, secrets: { authToken: { env: "TEAM_4320_UNSET" } } } } },
			}),
			(error: Error) =>
				error instanceof StorageConfigError &&
				error.source === "settings" &&
				error.field === "sessions.storage" &&
				error.reason === "secret-env-missing",
		);
	} finally {
		vi.unstubAllEnvs();
		removeTempDirectory(root);
	}
});
