/**
 * The interactive engine keeps the history search index of the session store it opens current as it saves: a session
 * it creates is indexed without a search.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, it } from "vitest";
import type { SessionEntry } from "../src/core/session-manager-types.js";
import { resolveSessionStore } from "../src/core/session-storage.js";
import { SESSION_FORMAT_VERSION, type SessionStore } from "../src/core/storage/session/types.js";
import { HISTORY_TEXT_FORMAT } from "../src/core/tools/history-session.js";
import { captureInteractiveEngineStartupEnv } from "../src/utils/interactive-engine-env.js";

const BASE = Date.parse("2026-11-01T00:00:00.000Z");

function users(count: number): SessionEntry[] {
	return Array.from({ length: count }, (_, index) => ({
		type: "message",
		id: `e${index + 1}`,
		parentId: null,
		timestamp: new Date(BASE + index * 1_000).toISOString(),
		message: { role: "user", content: `entry ${index + 1}`, timestamp: BASE + index * 1_000 },
	}));
}

describe("the session store of the interactive engine", () => {
	let root: string;
	let store: SessionStore | undefined;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "atomic-engine-history-index-"));
	});
	afterEach(async () => {
		await store?.close();
		store = undefined;
		rmSync(root, { recursive: true, force: true });
	});

	it("indexes each session it saves for history searches", async () => {
		captureInteractiveEngineStartupEnv({ version: 1, hostPid: process.pid, guardFile: join(root, "guard") });
		const cwd = join(root, "project");
		const agentDir = join(root, "agent");
		mkdirSync(cwd);
		mkdirSync(agentDir);
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ storage: { path: join(root, "sessions.sqlite") } }),
		);
		store = await resolveSessionStore(cwd, { agentDir });
		// The indexing starts once its module has loaded.
		await sleep(500);
		await store.create(
			{ id: "saved", version: SESSION_FORMAT_VERSION, createdAt: new Date(BASE).toISOString(), cwd },
			users(3),
		);
		const started = performance.now();
		while ((await store.searchIndex!.coverage("saved", HISTORY_TEXT_FORMAT))?.indexedSeq !== 3) {
			assert.ok(performance.now() - started < 5_000, "the session was indexed within 5 s of its save");
			await sleep(50);
		}
	});
});
