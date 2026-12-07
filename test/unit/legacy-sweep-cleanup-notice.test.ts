import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager, SqlSessionStore } from "@bastani/atomic";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import type { AgentSessionInternalSurface } from "../../packages/coding-agent/src/core/agent-session-methods.js";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import type { LegacySqlSweepResult } from "../../packages/coding-agent/src/core/snapshots/legacy-cleanup.js";
import {
	runLegacySweepAfterFirstPrompt,
	setLegacyBackgroundSweepTimingForTesting,
} from "../../packages/coding-agent/src/core/snapshots/legacy-sweep-scheduler.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { makeTempDirectory, removeTempDirectory, sleep } from "../helpers/runtime.js";

const MIB = 1024 * 1024;

/** Every notice the scheduler asked to record, as it asked: it asks while it handles a pass's result. */
const asked = vi.hoisted(() => [] as unknown[][]);

vi.mock("../../packages/coding-agent/src/core/storage/storage-cleanup-notice.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/storage/storage-cleanup-notice.js")>();
	return {
		...actual,
		recordStorageCleanupNotice: (...args: Parameters<typeof actual.recordStorageCleanupNotice>) => {
			asked.push(args);
			return actual.recordStorageCleanupNotice(...args);
		},
	};
});
const cleanups: (() => Promise<void>)[] = [];

beforeEach(() => {
	setLegacyBackgroundSweepTimingForTesting({ delayMs: 10, minIntervalMs: 0 });
});

afterEach(async () => {
	asked.length = 0;
	setLegacyBackgroundSweepTimingForTesting({});
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const pass = (result: Partial<LegacySqlSweepResult>): LegacySqlSweepResult => ({
	tombstonedEntries: 0,
	sessionsTouched: 0,
	deletedBlobs: 0,
	...result,
});

/**
 * A persisted session whose store's background passes return `results` in turn, the last one finished, with its own
 * agent directory; resolves once the scheduler has handled the last pass's result, so every notice it was going to ask
 * for has been asked for.
 */
async function sweep(
	results: LegacySqlSweepResult[],
): Promise<{ agentDir: string; notices: () => string[]; written: () => Promise<string[]> }> {
	const directory = makeTempDirectory("legacy-sweep-notice-");
	const db = await openNodeSqliteDatabase(join(directory, "sessions.sqlite"));
	const store = await SqlSessionStore.open(db);
	cleanups.push(async () => {
		await store.close();
		await db.close();
		removeTempDirectory(directory);
	});
	const at = "2026-10-01T00:00:00.000Z";
	await store.create({ id: "s1", version: 4, createdAt: at, cwd: "/repo" }, [
		{
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: at,
			message: { role: "user", content: "hi", timestamp: 0 },
		},
	] as unknown as SessionEntry[]);
	const scripted = [...results];
	let passes = 0;
	store.sweepLegacyBackground = async () => {
		passes += 1;
		return scripted.shift() ?? pass({ done: true });
	};
	const agentDir = join(directory, "agent");
	const session = {
		_disposed: false,
		_storageAgentDir: agentDir,
		sessionManager: await SessionManager.open(store, "s1"),
	};
	runLegacySweepAfterFirstPrompt(session as unknown as AgentSessionInternalSurface);
	const deadline = Date.now() + 5_000;
	while (passes < results.length) {
		if (Date.now() > deadline) throw new Error(`only ${passes} of ${results.length} passes ran`);
		await sleep(10);
	}
	// The scheduler handles a pass's result in a callback on the promise the pass returned: once the event loop has
	// turned after the last pass resolved, that callback has run.
	await new Promise((resolve) => setImmediate(resolve));
	await new Promise((resolve) => setImmediate(resolve));
	const folder = join(agentDir, "storage-notices");
	const notices = () =>
		existsSync(folder)
			? readdirSync(folder)
					.filter((name) => name.endsWith(".cleanup.json"))
					.map((name) => readFileSync(join(folder, name), "utf8"))
			: [];
	return {
		agentDir,
		notices,
		// The notice is written in the background: wait for it, not for a fixed time.
		written: async () => {
			const until = Date.now() + 5_000;
			while (notices().length === 0 && Date.now() < until) await sleep(10);
			return notices();
		},
	};
}

describe("the notice the background cleanup of old snapshot data leaves", () => {
	test("is recorded in the session's agent folder once a sweep that deleted blobs finishes", async () => {
		const { agentDir, written } = await sweep([
			pass({ deletedBlobs: 3, done: true, reclaimableBytes: 40 * MIB, storeLocation: "/stores/a.sqlite" }),
		]);
		assert.deepEqual(asked, [[agentDir, "/stores/a.sqlite", 40 * MIB]]);
		assert.deepEqual(
			(await written()).map((text) => JSON.parse(text)),
			[{ location: "/stores/a.sqlite", bytes: 40 * MIB }],
		);
	});

	test("counts blobs an earlier pass deleted, though the pass that finishes deletes none", async () => {
		const { written } = await sweep([
			pass({ deletedBlobs: 3, done: false }),
			pass({ deletedBlobs: 0, done: true, reclaimableBytes: 40 * MIB, storeLocation: "/stores/a.sqlite" }),
		]);
		assert.equal(asked.length, 1);
		assert.equal((await written()).length, 1);
	});

	test("isn't recorded when no pass deleted blobs", async () => {
		const { notices } = await sweep([
			pass({ deletedBlobs: 0, done: true, reclaimableBytes: 40 * MIB, storeLocation: "/stores/a.sqlite" }),
		]);
		assert.deepEqual(asked, [], "no notice was asked for");
		assert.deepEqual(notices(), []);
	});

	test("isn't recorded by a pass that hasn't finished, nor without the free space or the store's location", async () => {
		for (const scripted of [
			[
				pass({ deletedBlobs: 3, done: false, reclaimableBytes: 40 * MIB, storeLocation: "/stores/a.sqlite" }),
				pass({ deletedBlobs: 0, done: true }),
			],
			[pass({ deletedBlobs: 3, done: true, storeLocation: "/stores/a.sqlite" })],
			[pass({ deletedBlobs: 3, done: true, reclaimableBytes: 40 * MIB })],
		]) {
			asked.length = 0;
			const { notices } = await sweep(scripted);
			assert.deepEqual(asked, [], `no notice was asked for: ${JSON.stringify(scripted)}`);
			assert.deepEqual(notices(), [], JSON.stringify(scripted));
		}
	});
});
