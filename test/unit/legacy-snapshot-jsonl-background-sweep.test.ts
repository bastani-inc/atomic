import assert from "node:assert/strict";
import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import {
	jsonlFileToken,
	readLegacyJsonlSweepMarker,
} from "../../packages/coding-agent/src/core/snapshots/legacy-cleanup-jsonl.js";
import { JsonlSessionStore } from "../../packages/coding-agent/src/core/storage/session/jsonl-session-store.js";
import { sleep } from "../helpers/runtime.js";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MINUTE_MS = 60 * 1000;
/** A pass trusts only files whose status changed at least two seconds before it began (coarse timestamps). */
const COARSE_TIMESTAMP_MS = 2_100;
const MARKER = ".legacy-snapshot-sweep.json";
const at = "2026-11-01T00:00:00.000Z";

const scratch: string[] = [];
const stores: JsonlSessionStore[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const store of stores.splice(0)) await store.close().catch(() => {});
	for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function folder(): string {
	const directory = mkdtempSync(join(tmpdir(), "atomic-legacy-jsonl-background-"));
	scratch.push(directory);
	return directory;
}

async function open(directory: string): Promise<JsonlSessionStore> {
	const store = await JsonlSessionStore.open(directory, { exactDirectory: true });
	stores.push(store);
	return store;
}

/** A session written by 0.10.31: a message and, with `withSnapshot`, an old worktree snapshot entry after it. */
function entries(withSnapshot: boolean, text = "hello"): SessionEntry[] {
	return [
		{
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: at,
			message: { role: "user", content: text, timestamp: 1 },
		},
		...(withSnapshot
			? [{ type: "worktree_snapshot", id: "w1", parentId: "m1", timestamp: at, root: "/repo", snapshotId: "s" }]
			: []),
	] as unknown as SessionEntry[];
}

async function createSession(store: JsonlSessionStore, id: string, withSnapshot = true): Promise<void> {
	await store.create({ id, version: 4, createdAt: at, cwd: "/repo" }, entries(withSnapshot));
}

function sessionFile(directory: string, id: string): string {
	const name = readdirSync(directory).find(
		(entry) =>
			entry.endsWith(".jsonl") &&
			readFileSync(join(directory, entry), "utf8").split("\n", 1)[0]!.includes(`"id":"${id}"`),
	);
	assert.ok(name, `no session file for ${id}`);
	return join(directory, name);
}

function holdsOldEntry(directory: string, id: string): boolean {
	return readFileSync(sessionFile(directory, id), "utf8").includes('"worktree_snapshot"');
}

const sessionMessage = (id: string) =>
	`${JSON.stringify({ type: "message", id, parentId: "w1", timestamp: at, message: { role: "user", content: "more", timestamp: 2 } })}\n`;

describe("clearing one session's old snapshot entries in a JSONL store", () => {
	test("replaces them with tombstones that the same store reads at once, and reports the file's new epoch", async () => {
		const directory = folder();
		const store = await open(directory);
		const created = await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, entries(true));
		assert.equal((await store.load("s")).entries.length, 2);

		const result = await store.sweepLegacySession("s");

		assert.equal(result.tombstonedEntries, 1);
		assert.equal(result.sessionsTouched, 1);
		assert.equal(result.deletedBlobs, 0);
		const next = [JSON.parse(sessionMessage("m2")) as SessionEntry];
		await assert.rejects(store.append("s", next, { epoch: created.epoch, expectSeq: created.lastSeq }));
		await store.append("s", next, { epoch: result.epoch, expectSeq: created.lastSeq });
		const loaded = await store.load("s");
		assert.deepEqual(
			loaded.entries.map((entry) => (entry.type === "custom" ? entry.customType : entry.type)),
			["message", "atomic.snapshot.removed", "message"],
		);
	});

	test("leaves a session with no old entries as it is and says why", async () => {
		const store = await open(folder());
		await createSession(store, "clean", false);
		assert.deepEqual(await store.sweepLegacySession("clean"), {
			tombstonedEntries: 0,
			sessionsTouched: 0,
			deletedBlobs: 0,
			skippedReason: "no-legacy-entries",
		});
	});

	test("touches nothing for a session the store doesn't have, or once the store is closed", async () => {
		const directory = folder();
		const store = await open(directory);
		await createSession(store, "s");
		assert.deepEqual(await store.sweepLegacySession("missing"), {
			tombstonedEntries: 0,
			sessionsTouched: 0,
			deletedBlobs: 0,
		});
		await store.close();
		assert.deepEqual(await store.sweepLegacySession("s"), {
			tombstonedEntries: 0,
			sessionsTouched: 0,
			deletedBlobs: 0,
		});
		assert.ok(holdsOldEntry(directory, "s"));
	});

	test("another process opening the store after the rewrite reads every entry where it is", async () => {
		const directory = folder();
		const store = await open(directory);
		await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, [
			...entries(true),
			JSON.parse(sessionMessage("m2")) as SessionEntry,
		]);
		await store.load("s");
		await store.sweepLegacySession("s");

		const other = await open(directory);
		const loaded = await other.load("s");
		assert.deepEqual(
			loaded.entries.map((entry) => entry.id),
			["m1", "w1", "m2"],
		);
		assert.equal(loaded.entries[1]!.type, "custom");
	});
});

describe("the background clearing of a JSONL store's old snapshot entries", () => {
	test("clears a file only once a look a whole day after its first look finds it unchanged", async () => {
		const directory = folder();
		const store = await open(directory);
		await createSession(store, "s");
		const t0 = Date.now();
		const pass = (nowMs: number) => store.sweepLegacyBackground({ nowMs, lookIntervalMs: 0 });

		assert.equal((await pass(t0)).tombstonedEntries, 0);
		assert.equal((await pass(t0 + DAY_MS - 1)).tombstonedEntries, 0);
		assert.ok(holdsOldEntry(directory, "s"));
		const cleared = await pass(t0 + DAY_MS);
		assert.deepEqual([cleared.tombstonedEntries, cleared.sessionsTouched, cleared.scannedRows], [1, 1, 1]);
		assert.ok(!holdsOldEntry(directory, "s"));
	});

	test("files changed more than two seconds before the passes that wait on them are all cleared a day later", async () => {
		const directory = folder();
		const store = await open(directory);
		await createSession(store, "older");
		await sleep(COARSE_TIMESTAMP_MS);
		await createSession(store, "newer");
		await sleep(COARSE_TIMESTAMP_MS);
		const t0 = Date.now();
		await store.sweepLegacyBackground({ nowMs: t0, lookIntervalMs: 0 });
		assert.equal(
			(await store.sweepLegacyBackground({ nowMs: t0 + HOUR_MS, lookIntervalMs: 0 })).tombstonedEntries,
			0,
		);

		const later = await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS, lookIntervalMs: 0 });
		assert.equal(later.tombstonedEntries, 2);
		assert.ok(!holdsOldEntry(directory, "older"));
		assert.ok(!holdsOldEntry(directory, "newer"));
	});

	test("the same store reads and appends to a file the clearing rewrote", async () => {
		const directory = folder();
		const store = await open(directory);
		const created = await store.create({ id: "s", version: 4, createdAt: at, cwd: "/repo" }, entries(true));
		await store.load("s");
		const t0 = Date.now();
		await store.sweepLegacyBackground({ nowMs: t0, lookIntervalMs: 0 });
		assert.equal((await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS, lookIntervalMs: 0 })).tombstonedEntries, 1);

		await store.append("s", [JSON.parse(sessionMessage("m2")) as SessionEntry], { expectSeq: created.lastSeq });
		assert.deepEqual(
			(await store.load("s")).entries.map((entry) => (entry.type === "custom" ? entry.customType : entry.type)),
			["message", "atomic.snapshot.removed", "message"],
		);
	});

	test("a file whose text only names an old snapshot entry's type is read but never rewritten", async () => {
		const directory = folder();
		const store = await open(directory);
		await store.create({ id: "talk", version: 4, createdAt: at, cwd: "/repo" }, entries(false, "worktree_snapshot"));
		const before = readFileSync(sessionFile(directory, "talk"));
		const t0 = Date.now();
		await store.sweepLegacyBackground({ nowMs: t0, lookIntervalMs: 0 });

		const later = await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS, lookIntervalMs: 0 });
		assert.deepEqual([later.tombstonedEntries, later.sessionsTouched], [0, 0]);
		assert.deepEqual(readFileSync(sessionFile(directory, "talk")), before);
		assert.deepEqual((await readLegacyJsonlSweepMarker(directory)).looks, {}, "its first look is forgotten");
	});

	test("also waits until two looks of this process were 15 minutes apart on its monotonic clock", async () => {
		const directory = folder();
		const store = await open(directory);
		await createSession(store, "s");
		let monotonic = 1_000;
		vi.spyOn(performance, "now").mockImplementation(() => monotonic);
		const t0 = Date.now();
		const pass = () => store.sweepLegacyBackground({ nowMs: t0 + 2 * DAY_MS });

		await store.sweepLegacyBackground({ nowMs: t0 });
		monotonic += 15 * MINUTE_MS - 1;
		assert.equal((await pass()).tombstonedEntries, 0);
		monotonic += 1;
		assert.equal((await pass()).tombstonedEntries, 1);
	});

	test("a file that changed since its first look gets a new first look and waits a day from it", async () => {
		const directory = folder();
		const store = await open(directory);
		await createSession(store, "s");
		const t0 = Date.now();
		const pass = (nowMs: number) => store.sweepLegacyBackground({ nowMs, lookIntervalMs: 0 });

		await pass(t0);
		appendFileSync(sessionFile(directory, "s"), sessionMessage("m2"));
		assert.equal((await pass(t0 + DAY_MS + HOUR_MS)).tombstonedEntries, 0);
		assert.equal((await pass(t0 + DAY_MS + HOUR_MS)).tombstonedEntries, 0);
		assert.equal((await pass(t0 + 2 * DAY_MS + HOUR_MS)).tombstonedEntries, 1);
	});

	test("a file rewritten in place at the same size counts as changed", async () => {
		const directory = folder();
		const store = await open(directory);
		await createSession(store, "s");
		const file = sessionFile(directory, "s");
		const t0 = Date.now();
		const pass = (nowMs: number) => store.sweepLegacyBackground({ nowMs, lookIntervalMs: 0 });

		await pass(t0);
		const before = readFileSync(file, "utf8");
		await sleep(20);
		writeFileSync(file, before.replace('"hello"', '"howdy"'));
		assert.equal(statSync(file).size, Buffer.byteLength(before));
		assert.equal((await pass(t0 + DAY_MS + HOUR_MS)).tombstonedEntries, 0);
		assert.ok(holdsOldEntry(directory, "s"));
	});

	test("a file whose first look another process replaced after a change waits for this process to see it too", async () => {
		const directory = folder();
		const store = await open(directory);
		const other = await open(directory);
		await createSession(store, "s");
		const t0 = Date.now();

		await store.sweepLegacyBackground({ nowMs: t0, lookIntervalMs: 0 });
		appendFileSync(sessionFile(directory, "s"), sessionMessage("m2"));
		await other.sweepLegacyBackground({ nowMs: t0, lookIntervalMs: 0 });

		const later = () => store.sweepLegacyBackground({ nowMs: t0 + DAY_MS + HOUR_MS, lookIntervalMs: 0 });
		assert.equal((await later()).tombstonedEntries, 0, "this process saw only the file before the change");
		assert.equal((await later()).tombstonedEntries, 1);
	});

	test("a first look one process recorded is used by the next process, even when nothing else in the folder changed", async () => {
		const directory = folder();
		const first = await JsonlSessionStore.open(directory, { exactDirectory: true });
		const now = Date.now();
		vi.spyOn(Date, "now").mockReturnValue(now);
		await first.sweepLegacyBackground({ nowMs: now, lookIntervalMs: 0 });
		await createSession(first, "s");
		await first.sweepLegacyBackground({ nowMs: now, lookIntervalMs: 0 });
		await first.close();
		vi.restoreAllMocks();

		const next = await open(directory);
		const later = () => next.sweepLegacyBackground({ nowMs: now + DAY_MS + HOUR_MS, lookIntervalMs: 0 });
		assert.equal((await later()).tombstonedEntries, 0, "this process hadn't looked yet");
		assert.equal((await later()).tombstonedEntries, 1);
	});

	test("a pass clears at most the number of files it is given, 16 when not given, and says it isn't done", async () => {
		const directory = folder();
		const store = await open(directory);
		for (let index = 0; index < 19; index += 1) await createSession(store, `s${index}`);
		const t0 = Date.now();
		await store.sweepLegacyBackground({ nowMs: t0, lookIntervalMs: 0 });

		const limited = await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS, lookIntervalMs: 0, maxSessions: 2 });
		assert.equal(limited.tombstonedEntries, 2);
		assert.equal(limited.done, false);

		const unlimited = await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS, lookIntervalMs: 0 });
		assert.equal(unlimited.tombstonedEntries, 16);
		assert.equal(unlimited.done, false);
	});

	test("a pass given no files to clear reads nothing", async () => {
		const directory = folder();
		const store = await open(directory);
		await createSession(store, "s");
		assert.deepEqual(await store.sweepLegacyBackground({ maxSessions: 0 }), {
			tombstonedEntries: 0,
			sessionsTouched: 0,
			deletedBlobs: 0,
		});
		assert.ok(!existsSync(join(directory, MARKER)));
	});

	test("a pass that stopped at its limit still reads the files it didn't reach on the next pass", async () => {
		const directory = folder();
		const store = await open(directory);
		for (const id of ["a", "b", "c"]) await createSession(store, id);
		const t0 = Date.now();
		await store.sweepLegacyBackground({ nowMs: t0, lookIntervalMs: 0 });
		await sleep(COARSE_TIMESTAMP_MS);

		await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS, lookIntervalMs: 0, maxSessions: 1 });
		const rest = await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS, lookIntervalMs: 0 });
		assert.equal(rest.tombstonedEntries, 2);
		assert.deepEqual(
			["a", "b", "c"].filter((id) => holdsOldEntry(directory, id)),
			[],
		);
	});

	test("a closed store clears nothing and records nothing", async () => {
		const directory = folder();
		const store = await open(directory);
		await createSession(store, "s");
		await store.close();
		assert.deepEqual(await store.sweepLegacyBackground({ lookIntervalMs: 0 }), {
			tombstonedEntries: 0,
			sessionsTouched: 0,
			deletedBlobs: 0,
		});
		assert.ok(!existsSync(join(directory, MARKER)));
	});

	test("a store closed while a pass runs stops the pass and records nothing", async () => {
		const directory = folder();
		const store = await open(directory);
		await createSession(store, "s");
		const pass = store.sweepLegacyBackground({ lookIntervalMs: 0 });
		await store.close();
		const result = await pass;
		assert.equal(result.tombstonedEntries, 0);
		assert.equal(result.done, false);
		assert.ok(!existsSync(join(directory, MARKER)));
	});

	describe("its record of first looks, shared by every process", () => {
		test("is kept private to its owner", { skip: process.platform === "win32" }, async () => {
			const directory = folder();
			const store = await open(directory);
			await createSession(store, "s");
			await store.sweepLegacyBackground({ lookIntervalMs: 0 });
			assert.equal(statSync(join(directory, MARKER)).mode & 0o777, 0o600);
		});

		test("when it can't be written, the pass still finishes and leaves no temporary file", async () => {
			const directory = folder();
			mkdirSync(join(directory, MARKER));
			const store = await open(directory);
			await createSession(store, "s");
			await store.sweepLegacyBackground({ lookIntervalMs: 0 });
			assert.deepEqual(
				readdirSync(directory).filter((name) => name.endsWith(".tmp")),
				[],
			);
		});

		test("a look in it that isn't one is ignored, and the rest of it is still used", async () => {
			const directory = folder();
			const store = await open(directory);
			await createSession(store, "kept");
			await createSession(store, "broken");
			const t0 = Date.now();
			await store.sweepLegacyBackground({ nowMs: t0, lookIntervalMs: 0 });
			const marker = JSON.parse(readFileSync(join(directory, MARKER), "utf8")) as {
				clean: Record<string, string>;
				looks: Record<string, unknown>;
			};
			const broken = sessionFile(directory, "broken").slice(directory.length + 1);
			writeFileSync(
				join(directory, MARKER),
				JSON.stringify({ ...marker, looks: { ...marker.looks, [broken]: null } }),
			);

			const later = await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS + HOUR_MS, lookIntervalMs: 0 });
			assert.equal(later.tombstonedEntries, 1);
			assert.ok(!holdsOldEntry(directory, "kept"));
			assert.ok(holdsOldEntry(directory, "broken"));
		});

		test("a first look whose time isn't a finite number doesn't count as a day old", async () => {
			const directory = folder();
			const store = await open(directory);
			await createSession(store, "s");
			const file = sessionFile(directory, "s");
			const t0 = Date.now();
			await store.sweepLegacyBackground({ nowMs: t0, lookIntervalMs: 0 });
			const token = await jsonlFileToken(file);
			const key = file.slice(directory.length + 1);
			for (const atMs of ['"yesterday"', "-1e999"]) {
				writeFileSync(
					join(directory, MARKER),
					`{"clean":{},"looks":{"${key}":{"token":"${token}","atMs":${atMs}}}}`,
				);
				const result = await store.sweepLegacyBackground({ nowMs: t0, lookIntervalMs: 0 });
				assert.equal(result.tombstonedEntries, 0, `a first look at ${atMs}`);
			}
			assert.ok(holdsOldEntry(directory, "s"));
		});

		test("a record that isn't well formed is read as none, so its files are read again, and one with no list of looks keeps its clean files", async () => {
			const directory = folder();
			const store = await open(directory);
			await createSession(store, "s", false);
			await sleep(COARSE_TIMESTAMP_MS);
			assert.equal((await store.sweepLegacyBackground({ lookIntervalMs: 0 })).scannedRows, 1);
			const { clean } = JSON.parse(readFileSync(join(directory, MARKER), "utf8")) as {
				clean: Record<string, string>;
			};
			const [file] = Object.keys(clean);
			assert.ok(file !== undefined, "the file was recorded clean");
			for (const [marker, filesRead] of [
				[JSON.stringify({ clean }), 0],
				[JSON.stringify({ clean, looks: null }), 0],
				[JSON.stringify({ clean: { [file]: 1 }, looks: {} }), 1],
				['{"clean":null,"looks":{}}', 1],
				["not a record", 1],
			] as const) {
				writeFileSync(join(directory, MARKER), marker);
				const result = await store.sweepLegacyBackground({ lookIntervalMs: 0 });
				assert.equal(result.scannedRows, filesRead, marker);
			}
		});

		test("a file that is gone has no token, so nothing is recorded of it", async () => {
			assert.equal(await jsonlFileToken(join(folder(), "gone.jsonl")), undefined);
		});

		test("keeps no first look at a file once it holds no old entry", async () => {
			const directory = folder();
			const store = await open(directory);
			await createSession(store, "s");
			await store.sweepLegacyBackground({ lookIntervalMs: 0 });
			assert.equal(Object.keys((await readLegacyJsonlSweepMarker(directory)).looks).length, 1);
			await store.sweepLegacySession("s");
			await store.sweepLegacyBackground({ lookIntervalMs: 0 });
			assert.deepEqual((await readLegacyJsonlSweepMarker(directory)).looks, {});
		});

		test("a pass that read every file forgets its looks at files that are gone", async () => {
			const directory = folder();
			const store = await open(directory);
			await createSession(store, "kept");
			await createSession(store, "gone");
			const goneKey = sessionFile(directory, "gone").slice(directory.length + 1);
			await store.sweepLegacyBackground({ lookIntervalMs: 0 });
			rmSync(sessionFile(directory, "gone"));
			await store.sweepLegacyBackground({ lookIntervalMs: 0 });
			const looks = (JSON.parse(readFileSync(join(directory, MARKER), "utf8")) as { looks: object }).looks;
			assert.equal(goneKey in looks, false);
			assert.equal(Object.keys(looks).length, 1);
		});
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"a session file that can't be read doesn't stop the pass",
		async () => {
			const directory = folder();
			const store = await open(directory);
			await createSession(store, "locked");
			await createSession(store, "s");
			const locked = sessionFile(directory, "locked");
			chmodSync(locked, 0o000);
			try {
				const t0 = Date.now();
				await store.sweepLegacyBackground({ nowMs: t0, lookIntervalMs: 0 });
				const later = await store.sweepLegacyBackground({ nowMs: t0 + DAY_MS, lookIntervalMs: 0 });
				assert.equal(later.tombstonedEntries, 1);
			} finally {
				chmodSync(locked, 0o600);
			}
		},
	);
});
