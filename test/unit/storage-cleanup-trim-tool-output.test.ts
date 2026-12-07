import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { runStorageCommand } from "../../packages/coding-agent/src/cli/storage-command.js";
import type { SessionEntry } from "../../packages/coding-agent/src/core/session-manager-types.js";
import { sessionOpenProcessMarker } from "../../packages/coding-agent/src/core/session-open-markers.js";
import { openNodeSqliteDatabase } from "../../packages/coding-agent/src/core/storage/node-sqlite.js";
import { completeSessionForkStream } from "../../packages/coding-agent/src/core/storage/session/branch-fork-source.js";
import { SqlSessionStore } from "../../packages/coding-agent/src/core/storage/session/sql-session-store.js";
import { indexSessionHistory } from "../../packages/coding-agent/src/core/tools/history-indexer.js";
import { createHistoryRouter } from "../../packages/coding-agent/src/core/tools/history-protocol.js";
import { makeTempDirectory, removeTempDirectory } from "../helpers/runtime.js";

const STORAGE_VARIABLES = [
	"ATOMIC_STORAGE",
	"ATOMIC_SESSIONS_STORAGE",
	"ATOMIC_WORKFLOWS_JOURNAL",
	"ATOMIC_CODING_AGENT_SESSION_DIR",
	"ATOMIC_WORKFLOW_JOURNAL_PATH",
];
const OLD = "2026-01-01T00:00:00.000Z";
const NOTE =
	/\n\n\[… [\d,]+ characters of this tool output were removed by "atomic storage cleanup --trim-tool-output" …\]\n\n/;

let root: string;
let agentDir: string;
let project: string;
let path: string;

beforeEach(() => {
	for (const name of STORAGE_VARIABLES) vi.stubEnv(name, "");
	root = makeTempDirectory("storage-trim-");
	agentDir = join(root, "agent");
	project = join(root, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(project, { recursive: true });
	path = join(root, "sessions.sqlite");
});

afterEach(() => {
	vi.unstubAllEnvs();
	removeTempDirectory(root);
});

async function cleanup(
	flags: readonly string[],
	confirm?: (question: string) => Promise<boolean>,
): Promise<{ code: number; out: string; err: string; asked: string[] }> {
	const out: string[] = [];
	const err: string[] = [];
	const asked: string[] = [];
	const code = await runStorageCommand(["cleanup", ...flags, "--storage", JSON.stringify({ path })], {
		cwd: project,
		agentDir,
		log: (line) => out.push(line),
		error: (line) => err.push(line),
		...(confirm === undefined
			? {}
			: {
					confirm: async (question: string) => {
						asked.push(question);
						return await confirm(question);
					},
				}),
	});
	return { code, out: out.join("\n"), err: err.join("\n"), asked };
}

function user(id: string, parentId: string | null, at: string, text: string): SessionEntry {
	return { type: "message", id, parentId, timestamp: at, message: { role: "user", content: text, timestamp: 1 } };
}

function toolResult(id: string, parentId: string, at: string, text: string): SessionEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: at,
		message: {
			role: "toolResult",
			toolCallId: `call-${id}`,
			toolName: "bash",
			content: [{ type: "text", text }],
			details: { wallTimeMs: 5 },
			isError: false,
			timestamp: 1,
		},
	} as SessionEntry;
}

/** A long tool output whose head, middle and tail each hold a word of their own. */
function output(chars: number): string {
	const filler = "0123456789abcdef\n".repeat(Math.ceil(chars / 17)).slice(0, chars - 60);
	const half = Math.floor(filler.length / 2);
	return `HEADWORD\n${filler.slice(0, half)}\nMIDDLEWORD\n${filler.slice(half)}\nTAILWORD\n`;
}

async function withStore<T>(body: (store: SqlSessionStore) => Promise<T>): Promise<T> {
	const database = await openNodeSqliteDatabase(path);
	try {
		const store = await SqlSessionStore.open(database);
		try {
			return await body(store);
		} finally {
			await store.close();
		}
	} finally {
		await database.close();
	}
}

/** Session `id`: a user message, an old long tool result, an old chunked one, an old short one and a recent long one. */
async function saveSession(store: SqlSessionStore, id: string): Promise<void> {
	const now = new Date().toISOString();
	await store.create({ id, version: 4, createdAt: OLD, cwd: "/repo" }, [
		user(`${id}-u`, null, OLD, `question ${"q".repeat(40_000)}`),
		toolResult(`${id}-long`, `${id}-u`, OLD, output(60_000)),
		toolResult(`${id}-chunked`, `${id}-long`, OLD, output(1_500_000)),
		toolResult(`${id}-short`, `${id}-chunked`, OLD, output(10_000)),
		toolResult(`${id}-recent`, `${id}-short`, now, output(60_000)),
	]);
}

function textOf(entry: SessionEntry): string {
	const message = (entry as { message: { content: string | { type: string; text?: string }[] } }).message;
	return typeof message.content === "string" ? message.content : message.content.map((block) => block.text).join("");
}

describe("atomic storage cleanup --trim-tool-output", () => {
	test("trims old long tool results to their first and last part, and keeps every entry, link and recent output", async () => {
		const before = await withStore(async (store) => {
			await saveSession(store, "old");
			return (await store.load("old")).entries;
		});

		const result = await cleanup(["--trim-tool-output", "90", "--yes", "--json"]);
		assert.equal(result.code, 0, result.err);
		const report = JSON.parse(result.out) as { trimmedToolOutput: Record<string, number> };
		assert.equal(report.trimmedToolOutput.results, 2);
		assert.equal(report.trimmedToolOutput.sessions, 1);
		assert.equal(report.trimmedToolOutput.sessionsInUse, 0);
		assert.ok(report.trimmedToolOutput.bytesFreed > 1_500_000, `${report.trimmedToolOutput.bytesFreed}`);

		const after = await withStore(async (store) => (await store.load("old")).entries);
		assert.deepEqual(
			after.map((entry) => [entry.id, entry.parentId]),
			before.map((entry) => [entry.id, entry.parentId]),
		);
		const byId = new Map(after.map((entry) => [entry.id, entry]));
		for (const id of ["old-long", "old-chunked"]) {
			const text = textOf(byId.get(id)!);
			assert.match(text, NOTE, `${id} holds the note where its middle was`);
			assert.ok(
				text.startsWith("HEADWORD\n") && text.endsWith("\nTAILWORD\n"),
				`${id} keeps its first and last part`,
			);
			assert.doesNotMatch(text, /MIDDLEWORD/);
			const message = (byId.get(id) as { message: Record<string, unknown> }).message;
			assert.deepEqual(
				{ toolCallId: message.toolCallId, isError: message.isError, details: message.details },
				{ toolCallId: `call-${id}`, isError: false, details: { wallTimeMs: 5 } },
			);
		}
		for (const id of ["old-u", "old-short", "old-recent"])
			assert.equal(textOf(byId.get(id)!), textOf(before.find((entry) => entry.id === id)!), `${id} is unchanged`);
	});

	test("trims a tool result of wide characters, and one stored in chunks whose details come before its role", async () => {
		await withStore(async (store) => {
			const wide = toolResult("wide", "u", OLD, `HEADWORD\n${"😀".repeat(9_000)}\nTAILWORD\n`);
			// Its message's details come first in its JSON, ahead of its role, and fill the first chunk.
			const late = {
				type: "message",
				id: "late",
				parentId: "wide",
				timestamp: OLD,
				message: {
					details: { log: "d".repeat(1_100_000) },
					role: "toolResult",
					toolCallId: "call-late",
					toolName: "bash",
					content: [{ type: "text", text: output(60_000) }],
					isError: false,
					timestamp: 1,
				},
			} as unknown as SessionEntry;
			await store.create({ id: "odd", version: 4, createdAt: OLD, cwd: "/repo" }, [
				user("u", null, OLD, "go"),
				wide,
				late,
			]);
		});
		const result = await cleanup(["--trim-tool-output", "90", "--yes", "--json"]);
		assert.equal(result.code, 0, result.err);
		assert.equal((JSON.parse(result.out) as { trimmedToolOutput: { results: number } }).trimmedToolOutput.results, 2);
		await withStore(async (store) => {
			const entries = (await store.load("odd")).entries;
			for (const id of ["wide", "late"]) assert.match(textOf(entries.find((entry) => entry.id === id)!), NOTE, id);
			const late = entries.find((entry) => entry.id === "late") as unknown as {
				message: { details: { log: string } };
			};
			assert.equal(late.message.details.log.length, 1_100_000, "details stay as they were");
		});
	});

	test("says in a dry run what it would trim, and changes nothing", async () => {
		const before = await withStore(async (store) => {
			await saveSession(store, "old");
			return (await store.load("old")).entries;
		});

		const planned = await cleanup(["--trim-tool-output", "90", "-n"]);
		assert.equal(planned.code, 0, planned.err);
		assert.match(
			planned.out,
			/^Would trim 2 tool results older than 90 days in 1 session to their first and last part \(about 1\.\d MB\)\.$/m,
		);
		assert.deepEqual(await withStore(async (store) => (await store.load("old")).entries), before);
	});

	test("is done once: a second run trims nothing", async () => {
		await withStore((store) => saveSession(store, "old"));
		assert.equal((await cleanup(["--trim-tool-output", "90", "--yes"])).code, 0);
		const again = await cleanup(["--trim-tool-output", "90", "--yes", "--json"]);
		assert.equal(again.code, 0, again.err);
		assert.equal((JSON.parse(again.out) as { trimmedToolOutput: { results: number } }).trimmedToolOutput.results, 0);
	});

	test("skips a session a running process has open, and one whose entries a running fork reads", async () => {
		const before = await withStore(async (store) => {
			await saveSession(store, "busy");
			await saveSession(store, "parent");
			await saveSession(store, "idle");
			await store.openMarkers.put("busy", sessionOpenProcessMarker());
			const head = await store.readEntrySizes("parent", 1, 0);
			await store.createFork(
				{ id: "fork", version: 4, createdAt: OLD, cwd: "/repo" },
				completeSessionForkStream("parent", head.epoch, 5),
				{ store, sessionId: "parent", epoch: head.epoch, hashes: [], receipts: new Map() },
			);
			await store.openMarkers.put("fork", sessionOpenProcessMarker());
			return {
				busy: (await store.load("busy")).entries,
				parent: (await store.load("parent")).entries,
			};
		});

		const result = await cleanup(["--trim-tool-output", "90", "--yes", "--json"]);
		assert.equal(result.code, 0, result.err);
		const report = JSON.parse(result.out) as { trimmedToolOutput: Record<string, number> };
		assert.equal(report.trimmedToolOutput.sessions, 1, "only the idle session is trimmed");
		assert.ok(report.trimmedToolOutput.sessionsInUse >= 2, JSON.stringify(report.trimmedToolOutput));
		await withStore(async (store) => {
			assert.deepEqual((await store.load("busy")).entries, before.busy);
			assert.deepEqual((await store.load("parent")).entries, before.parent);
			assert.match(textOf((await store.load("idle")).entries.find((entry) => entry.id === "idle-long")!), NOTE);
		});
	});

	test("leaves history search sound: what was kept is found, what was removed isn't, even where the index saw it", async () => {
		await withStore(async (store) => {
			await saveSession(store, "old");
			assert.equal((await indexSessionHistory(store, "old")).outcome, "complete");
		});
		assert.equal((await cleanup(["--trim-tool-output", "90", "--yes"])).code, 0);
		await withStore(async (store) => {
			const history = createHistoryRouter({ cwd: "/repo", sessionStore: () => store });
			const search = async (pattern: string) =>
				(await history.search?.("history://sessions/old", {
					pattern,
					ignoreCase: false,
					literal: true,
					contextBefore: 0,
					contextAfter: 0,
				})) ?? "";
			assert.match(await search("HEADWORD"), /history:\/\/sessions\/old:2: HEADWORD/);
			assert.match(await search("TAILWORD"), /history:\/\/sessions\/old:3: TAILWORD/);
			assert.doesNotMatch(await search("MIDDLEWORD"), /old:[23]: MIDDLEWORD/);
			assert.match(await search("MIDDLEWORD"), /old:5: MIDDLEWORD/, "the recent output keeps its middle");
			// The note is new text the index never saw: a search finds it in both trimmed results all the same.
			const note = await search("characters of this tool output were removed");
			assert.match(note, /old:2: /);
			assert.match(note, /old:3: /);
		});
	});

	test("trims only what it showed before asking, even if more becomes trimmable meanwhile", async () => {
		const marker = sessionOpenProcessMarker();
		await withStore(async (store) => {
			await saveSession(store, "shown");
			await saveSession(store, "busy");
			await store.openMarkers.put("busy", marker);
		});
		const result = await cleanup(["--trim-tool-output", "90", "--json"], async () => {
			// The busy session closes while the question is on the screen.
			await withStore((store) => store.openMarkers.remove("busy", marker.token));
			return true;
		});
		assert.equal(result.code, 0, result.err);
		assert.deepEqual(result.asked, ["Trim 2 tool results? This can't be undone."]);
		await withStore(async (store) => {
			assert.match(textOf((await store.load("shown")).entries.find((entry) => entry.id === "shown-long")!), NOTE);
			assert.doesNotMatch(
				textOf((await store.load("busy")).entries.find((entry) => entry.id === "busy-long")!),
				NOTE,
				"the session that closed during the question isn't trimmed",
			);
		});
	});

	test("trims every result it showed before asking, across several batches of one session", async () => {
		await withStore(async (store) => {
			const entries: SessionEntry[] = [user("many-u", null, OLD, "go")];
			for (let index = 0; index < 40; index++)
				entries.push(toolResult(`many-${index}`, entries.at(-1)!.id, OLD, output(20_000)));
			await store.create({ id: "many", version: 4, createdAt: OLD, cwd: "/repo" }, entries);
		});
		const result = await cleanup(["--trim-tool-output", "90", "--json"], async () => true);
		assert.equal(result.code, 0, result.err);
		assert.deepEqual(result.asked, ["Trim 40 tool results? This can't be undone."]);
		assert.equal(
			(JSON.parse(result.out) as { trimmedToolOutput: { results: number } }).trimmedToolOutput.results,
			40,
		);
		await withStore(async (store) => {
			const trimmed = (await store.load("many")).entries.filter((entry) => NOTE.test(textOf(entry)));
			assert.equal(trimmed.length, 40);
		});
	});

	test("trims nothing of a session rewritten while the question waits, even where the preview counted an entry", async () => {
		await withStore((store) => saveSession(store, "moved"));
		const result = await cleanup(["--trim-tool-output", "90", "--json"], async () => {
			// The session is rewritten while the question is on the screen: other tool results now sit at the same seqs.
			await withStore(async (store) => {
				const now = new Date().toISOString();
				await store.replace(
					"moved",
					{ id: "moved", version: 4, createdAt: OLD, cwd: "/repo" },
					[
						user("other-u", null, OLD, "another question"),
						toolResult("other-long", "other-u", OLD, output(60_000)),
						toolResult("other-chunked", "other-long", OLD, output(1_500_000)),
						toolResult("other-short", "other-chunked", OLD, output(10_000)),
						toolResult("other-recent", "other-short", now, output(60_000)),
					],
					{ expectSeq: 5 },
				);
			});
			return true;
		});
		assert.equal(result.code, 0, result.err);
		await withStore(async (store) => {
			for (const entry of (await store.load("moved")).entries) assert.doesNotMatch(textOf(entry), NOTE, entry.id);
		});
	});

	test("trims a fork's own results it showed, after trimming the session whose entries the fork shares", async () => {
		await withStore(async (store) => {
			await saveSession(store, "parent");
			const head = await store.readEntrySizes("parent", 1, 0);
			await store.createFork(
				{ id: "zfork", version: 4, createdAt: OLD, cwd: "/repo" },
				completeSessionForkStream("parent", head.epoch, 5),
				{ store, sessionId: "parent", epoch: head.epoch, hashes: [], receipts: new Map() },
			);
			await store.append("zfork", [toolResult("zfork-own", "parent-recent", OLD, output(60_000))], { expectSeq: 5 });
		});
		const result = await cleanup(["--trim-tool-output", "90", "--json"], async () => true);
		assert.equal(result.code, 0, result.err);
		assert.deepEqual(result.asked, ["Trim 3 tool results? This can't be undone."]);
		assert.equal((JSON.parse(result.out) as { trimmedToolOutput: { results: number } }).trimmedToolOutput.results, 3);
		await withStore(async (store) => {
			assert.match(textOf((await store.load("zfork")).entries.find((entry) => entry.id === "zfork-own")!), NOTE);
		});
	});

	test("leaves a fork that shares a trimmed session's entries finding the trimmed text too", async () => {
		await withStore(async (store) => {
			await saveSession(store, "parent");
			const head = await store.readEntrySizes("parent", 1, 0);
			await store.createFork(
				{ id: "fork", version: 4, createdAt: OLD, cwd: "/repo" },
				completeSessionForkStream("parent", head.epoch, 5),
				{ store, sessionId: "parent", epoch: head.epoch, hashes: [], receipts: new Map() },
			);
			for (const id of ["parent", "fork"]) assert.equal((await indexSessionHistory(store, id)).outcome, "complete");
		});
		assert.equal((await cleanup(["--trim-tool-output", "90", "--yes"])).code, 0);
		await withStore(async (store) => {
			const history = createHistoryRouter({ cwd: "/repo", sessionStore: () => store });
			const found = await history.search?.("history://sessions/fork", {
				pattern: "characters of this tool output were removed",
				ignoreCase: false,
				literal: true,
				contextBefore: 0,
				contextAfter: 0,
			});
			assert.match(found ?? "", /fork:2: /);
		});
	});

	test("keeps an index write of text read before the trim out of the trimmed session's index", async () => {
		const database = await openNodeSqliteDatabase(path);
		const store = await SqlSessionStore.open(database);
		try {
			await saveSession(store, "old");
			// An indexer that has read the session's entries, from before the trim, and waits to write them.
			let reached!: () => void;
			let release!: () => void;
			const read = new Promise<void>((resolve) => {
				reached = resolve;
			});
			const go = new Promise<void>((resolve) => {
				release = resolve;
			});
			let held = false;
			const indexer = new Proxy(store, {
				get(target, key) {
					if (key === "readEntryRange")
						return async (...args: Parameters<NonNullable<SqlSessionStore["readEntryRange"]>>) => {
							const page = await target.readEntryRange(...args);
							if (!held) {
								held = true;
								reached();
								await go;
							}
							return page;
						};
					const value = Reflect.get(target, key, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
			const indexing = indexSessionHistory(indexer, "old");
			await read;
			assert.equal((await cleanup(["--trim-tool-output", "90", "--yes"])).code, 0);
			release();
			await indexing;
			await indexSessionHistory(store, "old");
			const history = createHistoryRouter({ cwd: "/repo", sessionStore: () => store });
			const found = await history.search?.("history://sessions/old", {
				pattern: "characters of this tool output were removed",
				ignoreCase: false,
				literal: true,
				contextBefore: 0,
				contextAfter: 0,
			});
			assert.match(found ?? "", /old:2: /);
		} finally {
			await store.close();
			await database.close();
		}
	});

	test("asks before trimming on a terminal, and changes nothing when the answer is no", async () => {
		const before = await withStore(async (store) => {
			await saveSession(store, "old");
			return (await store.load("old")).entries;
		});
		const declined = await cleanup(["--trim-tool-output", "90"], async () => false);
		assert.equal(declined.code, 1, declined.err);
		assert.deepEqual(declined.asked, ["Trim 2 tool results? This can't be undone."]);
		assert.deepEqual(await withStore(async (store) => (await store.load("old")).entries), before);

		const accepted = await cleanup(["--trim-tool-output", "90"], async () => true);
		assert.equal(accepted.code, 0, accepted.err);
		assert.match(accepted.out, /^Trimmed 2 tool results older than 90 days in 1 session/m);
	});

	test("refuses to trim a store that isn't a SQLite file or PostgreSQL store, and changes nothing", async () => {
		path = ":memory:";
		const refused = await cleanup(["--trim-tool-output", "90", "--yes"]);
		assert.equal(refused.code, 3);
		assert.match(
			refused.err,
			/--trim-tool-output works on a SQLite or PostgreSQL session store; .* Nothing changed\./,
		);
	});

	test("refuses without --yes where there is no terminal to ask on, and refuses a count of days that isn't whole", async () => {
		await withStore((store) => saveSession(store, "old"));
		const refused = await cleanup(["--trim-tool-output", "90"]);
		assert.equal(refused.code, 2);
		assert.match(refused.err, /can't be undone and there is no terminal to confirm it on: .* then with --yes/);
		for (const days of ["0", "1.5", "-3", "ninety"]) {
			const wrong = await cleanup(["--trim-tool-output", days, "--yes"]);
			assert.equal(wrong.code, 2, days);
			assert.match(wrong.err, /--trim-tool-output needs a whole number of days, 1 or more/);
		}
		const stray = await cleanup(["--yes"]);
		assert.equal(stray.code, 2);
		assert.match(stray.err, /--yes applies only to --trim-tool-output/);
		const after = await cleanup(["--trim-tool-output", "90", "--yes", "--json"]);
		assert.equal((JSON.parse(after.out) as { trimmedToolOutput: { results: number } }).trimmedToolOutput.results, 2);
	});
});
