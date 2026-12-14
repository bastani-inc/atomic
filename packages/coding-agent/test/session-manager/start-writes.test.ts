/**
 * #7133: a session that `createAgentSession` sets up writes the entries its setup adds (model, thinking level, name)
 * to the store with its next other entry, such as the Intercom id it registers under, or when setup ends, instead of
 * one write each. Each write waits for the session database's single writer, which is busy while many subagents run.
 * The session saves the same entries, in the same order, with the same parents, as one that writes each at once.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { getFixtureModel } from "../../../../test/helpers/catalog-model-fixtures.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.js";
import { createAgentSession } from "../../src/core/sdk.js";
import { SessionManager } from "../../src/core/session-manager.js";
import type { SessionEntry } from "../../src/core/session-manager-types.js";
import { SettingsManager } from "../../src/core/settings-manager.js";
import { MemorySessionStore } from "../../src/core/storage/session/memory-session-store.js";

const IDENTITY = "intercom_session_identity";
const NO_BUILTINS = { subagents: false, mcp: false, "web-access": false, intercom: false } as const;

const directories: string[] = [];

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A store that records the entry types of each append it is given, and can fail the next append. */
class CountingStore extends MemorySessionStore {
	readonly appends: string[][] = [];
	failNext: Error | undefined;
	override async append(...args: Parameters<MemorySessionStore["append"]>) {
		const [, entries] = args;
		if (this.failNext) {
			const failure = this.failNext;
			this.failNext = undefined;
			throw failure;
		}
		this.appends.push(entries.map((entry) => entry.type));
		return super.append(...args);
	}
}

async function session() {
	const store = new CountingStore();
	const manager = await SessionManager.create(store, "/project");
	return { store, manager };
}

/** What a session saved, without the times its entries were written at. */
function saved(entries: readonly SessionEntry[]) {
	return entries.map(({ timestamp: _timestamp, ...entry }) => entry);
}

/** The start entries a subagent's setup writes, in that order, before Intercom records the id it registered under. */
async function writeStart(manager: SessionManager) {
	await manager.appendStartState({ provider: "anthropic", modelId: "claude" }, "high");
	await manager.appendSessionInfo("worker");
	await manager.appendSessionInfo("worker");
}

describe("SessionManager.holdStartWrites (#7133)", () => {
	it("writes the start entries in one store write when released, as the same entries an unheld session saves", async () => {
		const held = await session();
		const release = held.manager.holdStartWrites();
		await writeStart(held.manager);

		assert.deepEqual(held.store.appends, []);
		assert.equal(held.manager.getSessionName(), "worker", "reads see a held entry");
		assert.equal(held.manager.getEntries().length, 4);
		await release();
		assert.deepEqual(held.store.appends, [["model_change", "thinking_level_change", "session_info", "session_info"]]);

		const plain = await session();
		await writeStart(plain.manager);
		assert.equal(plain.store.appends.length, 3);
		const reopened = await SessionManager.open(held.store, held.manager.getSessionId(), "/project");
		assert.deepEqual(saved(reopened.getEntries()), saved(held.manager.getEntries()));
		const shape = (entries: readonly SessionEntry[]) =>
			entries.map((entry, index) => ({
				type: entry.type,
				parent: entries.findIndex((other) => other.id === entry.parentId),
				index,
			}));
		assert.deepEqual(shape(reopened.getEntries()), shape(plain.manager.getEntries()));
		for (const entry of reopened.getEntries())
			assert.equal(held.manager.getEntrySeq(entry.id), reopened.getEntrySeq(entry.id));
	});

	it("saves the Intercom id before its append resolves, with the held start entries in front, as Intercom announces it after", async () => {
		const { store, manager } = await session();
		const release = manager.holdStartWrites();
		await writeStart(manager);
		await manager.appendCustomEntry(IDENTITY, { sessionId: manager.getSessionId(), intercomSessionId: "peer-1" });

		assert.deepEqual(store.appends, [
			["model_change", "thinking_level_change", "session_info", "session_info", "custom"],
		]);
		const reopened = await SessionManager.open(store, manager.getSessionId(), "/project");
		assert.deepEqual(saved(reopened.getEntries()), saved(manager.getEntries()));
		await release();
		assert.equal(store.appends.length, 1, "nothing was left to write");
	});

	it("writes an entry outside the start set before its append resolves, after the held entries, in one write", async () => {
		const { store, manager } = await session();
		const release = manager.holdStartWrites();
		await manager.appendSessionInfo("worker");
		await manager.appendCustomEntry("workspace_binding", { root: "/project" });

		assert.deepEqual(store.appends, [["session_info", "custom"]]);
		await manager.appendMessage({ role: "user", content: "task", timestamp: 1 });
		assert.deepEqual(store.appends, [["session_info", "custom"], ["message"]]);
		await release();
		assert.equal(store.appends.length, 2, "nothing was left to write");
		const reopened = await SessionManager.open(store, manager.getSessionId(), "/project");
		assert.deepEqual(saved(reopened.getEntries()), saved(manager.getEntries()));
	});

	it("continues the session's sequence after the release", async () => {
		const { store, manager } = await session();
		const release = manager.holdStartWrites();
		await writeStart(manager);
		await release();
		const id = await manager.appendMessage({ role: "user", content: "task", timestamp: 1 });

		assert.equal(manager.getEntrySeq(id), 5);
		assert.equal(manager.getLastSeq(), 5);
		const reopened = await SessionManager.open(store, manager.getSessionId(), "/project");
		assert.equal(reopened.getEntrySeq(id), 5);
		assert.equal(reopened.getLeafId(), id);
	});

	it("leaves the session as it was before the held entries when the process stops before the release", async () => {
		const { store, manager } = await session();
		await manager.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
		manager.holdStartWrites();
		await writeStart(manager);

		const reopened = await SessionManager.open(store, manager.getSessionId(), "/project");
		assert.deepEqual(
			reopened.getEntries().map((entry) => entry.type),
			["message"],
		);
		const id = await reopened.appendMessage({ role: "user", content: "again", timestamp: 2 });
		assert.equal(reopened.getEntrySeq(id), 2);
	});

	it("refuses every later append once a write of held entries fails, so memory never runs further ahead", async () => {
		const { store, manager } = await session();
		const release = manager.holdStartWrites();
		await writeStart(manager);
		const failure = new Error("disk full");
		store.failNext = failure;

		await assert.rejects(release(), failure);
		await assert.rejects(manager.appendMessage({ role: "user", content: "task", timestamp: 1 }), failure);
		assert.deepEqual(store.appends, []);
		const reopened = await SessionManager.open(store, manager.getSessionId(), "/project");
		assert.deepEqual(reopened.getEntries(), []);
	});

	it("writes held entries to their own session before the manager moves to another session", async () => {
		const { store, manager } = await session();
		const first = manager.getSessionId();
		const release = manager.holdStartWrites();
		await manager.appendSessionInfo("first");
		await manager.newSession();

		assert.deepEqual(store.appends, [["session_info"]], "written before the move");
		await manager.appendSessionInfo("second");
		await release();

		assert.deepEqual(store.appends, [["session_info"], ["session_info"]]);
		const firstSession = await SessionManager.open(store, first, "/project");
		assert.deepEqual(
			firstSession.getEntries().map((entry) => entry.type === "session_info" && entry.name),
			["first"],
		);
		const secondSession = await SessionManager.open(store, manager.getSessionId(), "/project");
		assert.deepEqual(
			secondSession.getEntries().map((entry) => entry.type === "session_info" && entry.name),
			["second"],
		);
	});

	it("writes held entries before the manager reads its own session again, so its next appends follow them", async () => {
		const { store, manager } = await session();
		const earlier = await manager.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
		await manager.appendMessage({ role: "user", content: "later", timestamp: 2 });
		const release = manager.holdStartWrites();
		await manager.appendSessionInfo("worker");
		await manager.branch(earlier);

		assert.deepEqual(store.appends.at(-1), ["session_info"], "written before the branch");
		await manager.appendSessionInfo("again");
		await manager.appendMessage({ role: "user", content: "branched", timestamp: 3 });
		await release();
		const reopened = await SessionManager.open(store, manager.getSessionId(), "/project");
		await reopened.loadFullHistory();
		assert.deepEqual(saved(reopened.getEntries()), saved(manager.getEntries()));
		assert.deepEqual(saved(reopened.getBranch()), saved(manager.getBranch()));
	});

	it("writes held entries before the manager moves its session to another store", async () => {
		const { store, manager } = await session();
		const release = manager.holdStartWrites();
		await writeStart(manager);
		const next = new CountingStore();
		await manager.rebindStore(next, true);

		assert.deepEqual(store.appends, [["model_change", "thinking_level_change", "session_info", "session_info"]]);
		const id = await manager.appendMessage({ role: "user", content: "task", timestamp: 1 });
		await release();
		const reopened = await SessionManager.open(next, manager.getSessionId(), "/project");
		assert.deepEqual(saved(reopened.getEntries()), saved(manager.getEntries()));
		assert.equal(reopened.getEntrySeq(id), 5);
	});

	it("leaves a later hold alone when an earlier hold's release runs again", async () => {
		const { store, manager } = await session();
		const first = manager.holdStartWrites();
		await first();
		const second = manager.holdStartWrites();
		await manager.appendSessionInfo("worker");
		await first();

		assert.deepEqual(store.appends, [], "the second hold still holds its entry");
		await second();
		assert.deepEqual(store.appends, [["session_info"]]);
	});

	it("writes nothing more and keeps no hold after the release", async () => {
		const { store, manager } = await session();
		const release = manager.holdStartWrites();
		await release();
		await manager.appendSessionInfo("worker");

		assert.deepEqual(store.appends, [["session_info"]]);
	});
});

describe("createAgentSession start writes (#7133)", () => {
	it("saves the entries its setup and its extensions' session_start write in one store write", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "atomic-start-writes-"));
		directories.push(cwd);
		const agentDir = join(cwd, "agent");
		const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			extensionFactories: [
				(atomic) => {
					atomic.on("session_start", async (_event, ctx) => {
						await atomic.setSessionName("worker");
						await atomic.appendEntry(IDENTITY, {
							sessionId: ctx.sessionManager.getSessionId(),
							intercomSessionId: "peer-1",
						});
					});
				},
			],
		});
		await resourceLoader.reload();
		const store = new CountingStore();
		const sessionManager = await SessionManager.create(store, cwd);
		const { session: created } = await createAgentSession({
			cwd,
			agentDir,
			model: getFixtureModel("anthropic", "claude-sonnet-4-5")!,
			thinkingLevel: "high",
			settingsManager,
			sessionManager,
			resourceLoader,
			builtins: NO_BUILTINS,
		});
		try {
			assert.deepEqual(store.appends, [
				["model_change", "thinking_level_change", "custom", "session_info", "custom"],
			]);
			const reopened = await SessionManager.open(store, sessionManager.getSessionId(), cwd);
			assert.deepEqual(saved(reopened.getEntries()), saved(sessionManager.getEntries()));
			assert.equal(reopened.getSessionName(), "worker");
		} finally {
			created.dispose();
		}
	});
});
