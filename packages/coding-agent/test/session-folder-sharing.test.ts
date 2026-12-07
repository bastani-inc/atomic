import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { ENV_AGENT_DIR, ENV_SESSION_DIR } from "../src/config.js";
import { SessionManager } from "../src/core/session-manager.ts";
import { getDefaultSessionDirPath, getLegacySessionDirPath } from "../src/core/session-manager-paths.ts";
import { JsonlSessionStore } from "../src/core/storage/session/jsonl-session-store.ts";

describe("one session folder per project (#7101)", () => {
	let root: string;
	let agentDir: string;
	let cwdA: string;
	let cwdB: string;
	let earlier: string;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-session-folder-")));
		agentDir = join(root, "agent");
		cwdA = join(root, "work", "a-b");
		cwdB = join(root, "work", "a", "b");
		mkdirSync(cwdA, { recursive: true });
		mkdirSync(cwdB, { recursive: true });
		vi.stubEnv(ENV_AGENT_DIR, agentDir);
		vi.stubEnv(ENV_SESSION_DIR, "");
		earlier = getLegacySessionDirPath(cwdA);
		assert.equal(getLegacySessionDirPath(cwdB), earlier);
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	});

	/** Saves a session with one message in `dir`, as a version before #7101 did in the folder it shared. */
	async function save(dir: string, cwd: string, id: string, at: number): Promise<string> {
		const manager = await SessionManager.create(cwd, dir, { id });
		await manager.appendMessage({ role: "user", content: `hello from ${id}`, timestamp: at });
		await manager.getSessionStore().close();
		return manager.getSessionFile()!;
	}

	const ids = (sessions: readonly { id: string }[]) => sessions.map((session) => session.id).sort();

	it("lists a shared earlier folder's sessions only for the project that recorded them", async () => {
		await save(earlier, cwdA, "a-old", 1_000);
		await save(earlier, cwdB, "b-old", 2_000);
		await save(getDefaultSessionDirPath(cwdA), cwdA, "a-new", 3_000);

		assert.deepEqual(ids(await SessionManager.list(cwdA, getDefaultSessionDirPath(cwdA))), ["a-new", "a-old"]);
		assert.deepEqual(ids(await SessionManager.list(cwdB, getDefaultSessionDirPath(cwdB))), ["b-old"]);
		assert.deepEqual(ids(await SessionManager.list(cwdA, earlier)), ["a-old"]);
		assert.deepEqual(ids(await SessionManager.list(cwdB, earlier)), ["b-old"]);
	});

	it("lists only the project's own sessions from its folder when another project saved one there", async () => {
		await save(getDefaultSessionDirPath(cwdA), cwdA, "a-own", 1_000);
		await save(getDefaultSessionDirPath(cwdA), cwdB, "b-in-a", 2_000);
		assert.deepEqual(ids(await SessionManager.list(cwdA, getDefaultSessionDirPath(cwdA))), ["a-own"]);
		assert.equal(await SessionManager.findById(cwdA, "b-in-a", getDefaultSessionDirPath(cwdA)), undefined);
	});

	it("saves through a store of the whole sessions folder into the project's own folder", async () => {
		await save(earlier, cwdA, "a-old", 1_000);
		await save(earlier, cwdB, "b-old", 2_000);
		const store = await JsonlSessionStore.open(join(agentDir, "sessions"));
		try {
			const manager = await SessionManager.create(store, cwdA);
			await manager.appendMessage({ role: "user", content: "new", timestamp: 3_000 });
			assert.equal(dirname(manager.getSessionFile()!), getDefaultSessionDirPath(cwdA));
			assert.deepEqual(ids(await SessionManager.list(cwdA, store)), ["a-old", manager.getSessionId()].sort());
			assert.deepEqual(ids(await SessionManager.list(cwdB, store)), ["b-old"]);
		} finally {
			await store.close();
		}
	});
	describe("reading the earlier folder only where it belongs", () => {
		it("finds a session in the project's own folder while the earlier folder exists", async () => {
			await save(earlier, cwdB, "b-old", 1_000);
			const own = await save(getDefaultSessionDirPath(cwdA), cwdA, "a-new", 5_000);
			assert.equal(await SessionManager.findById(cwdA, "a-new", getDefaultSessionDirPath(cwdA)), own);
		});
	});
});
