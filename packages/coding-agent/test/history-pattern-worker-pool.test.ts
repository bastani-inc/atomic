import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it, vi } from "vitest";

const machine = vi.hoisted(() => ({ cores: 1, workersStarted: 0 }));

vi.mock("node:os", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:os")>();
	const availableParallelism = () => machine.cores;
	return { ...actual, availableParallelism, default: { ...actual, availableParallelism } };
});

vi.mock("node:worker_threads", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:worker_threads")>();
	// Counts the pattern workers only: the store's connections run on workers too.
	class CountedWorker extends actual.Worker {
		constructor(...args: ConstructorParameters<typeof actual.Worker>) {
			super(...args);
			if (typeof args[0] === "string" && args[0].includes('"match-entries"')) machine.workersStarted++;
		}
	}
	return { ...actual, Worker: CountedWorker, default: { ...actual, Worker: CountedWorker } };
});

const PROJECT = resolve("/projects/history-pattern-worker-pool");
const BASE = Date.parse("2026-11-01T00:00:00.000Z");
const SESSIONS = 6;
const ENTRIES = 120;
/** Patterns whose batches take the native engine a while on text that is not all ASCII. */
const PATTERNS = ["\\w+\\b \\d{7}q", "dolor \\d{5}\\b", "(?i)LÖREM \\w+ \\d+7q"];

let dir: string;

beforeEach(() => {
	vi.resetModules();
	machine.workersStarted = 0;
	dir = mkdtempSync(join(tmpdir(), "history-pattern-worker-pool-"));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

/** Every search's output, searching all sessions at once with each pattern, on a machine with `cores` cores. */
async function searchAll(cores: number): Promise<string[]> {
	machine.cores = cores;
	const { openNodeSqliteDatabase } = await import("../src/core/storage/node-sqlite.js");
	const { SqlSessionStore } = await import("../src/core/storage/session/sql-session-store.js");
	const { SESSION_FORMAT_VERSION } = await import("../src/core/storage/session/types.js");
	const { createHistoryRouter } = await import("../src/core/tools/history-protocol.js");
	const raw = await openNodeSqliteDatabase(join(dir, `sessions-${cores}.sqlite`));
	const store = await SqlSessionStore.open(raw);
	try {
		for (let session = 0; session < SESSIONS; session++) {
			await store.create(
				{
					id: `s${session}`,
					version: SESSION_FORMAT_VERSION,
					createdAt: new Date(BASE).toISOString(),
					cwd: PROJECT,
				},
				Array.from({ length: ENTRIES }, (_, index) => {
					const seq = index + 1;
					const hit = (seq * (session + 3)) % 41 === 0 ? `code ${1234560 + seq}q dolor ${10000 + seq}\n` : "";
					return {
						type: "message" as const,
						id: `e${seq}`,
						parentId: seq === 1 ? null : `e${seq - 1}`,
						timestamp: new Date(BASE + seq * 1000).toISOString(),
						message: {
							role: "user" as const,
							content: `${hit}${"lörem ipsum dolor 12345\n".repeat(400)}`,
							timestamp: BASE + seq * 1000,
						},
					};
				}),
			);
		}
		const router = createHistoryRouter({ cwd: PROJECT, sessionStore: () => store, budget: { timeMs: 20_000 } });
		return await Promise.all(
			Array.from({ length: SESSIONS }, (_, session) => PATTERNS.map((pattern) => ({ session, pattern })))
				.flat()
				.map(
					async ({ session, pattern }) =>
						(await router.search!(`history://sessions/s${session}`, {
							pattern,
							ignoreCase: false,
							literal: false,
							contextBefore: 1,
							contextAfter: 1,
						})) ?? "",
				),
		);
	} finally {
		await store.close();
		await raw.close();
	}
}

describe("history pattern workers shared by many searches", () => {
	it("give every search the same answer with one shared worker as with several, which run at once", async () => {
		const one = await searchAll(3);
		assert.equal(machine.workersStarted, 1, "a machine with 3 cores keeps one shared pattern worker");
		machine.workersStarted = 0;
		vi.resetModules();
		const several = await searchAll(6);
		assert.ok(
			machine.workersStarted > 1 && machine.workersStarted <= 4,
			`a machine with 6 cores ran its searches on ${machine.workersStarted} shared workers`,
		);
		assert.ok(
			one.some((output) => /^history:\/\/sessions\/s\d+:\d+: code \d{7}q/m.test(output)),
			"the searches found matches",
		);
		assert.deepEqual(several, one);
	});
});
