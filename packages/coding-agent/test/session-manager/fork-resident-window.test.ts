import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "vitest";
import { interceptConnectionRequests } from "../../../../test/helpers/sqlite-connection-requests.js";
import { useTemporaryAgentDir } from "../../../../test/helpers/temporary-agent-dir.js";
import { SessionManager } from "../../src/core/session-manager.js";
import type { SessionEntry } from "../../src/core/session-manager-types.js";
import { openNodeSqliteDatabase } from "../../src/core/storage/node-sqlite.js";
import { SqlSessionStore } from "../../src/core/storage/session/sql-session-store.js";

useTemporaryAgentDir();

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function openStore(): Promise<SqlSessionStore> {
	const dir = await mkdtemp(join(tmpdir(), "fork-resident-window-"));
	const database = await openNodeSqliteDatabase(join(dir, "store.sqlite"));
	const store = await SqlSessionStore.open(database);
	cleanups.push(async () => {
		await store.close();
		await database.close();
		await rm(dir, { recursive: true, force: true });
	});
	return store;
}

function random(seed: number): () => number {
	let state = Math.imul(seed, 2654435761) >>> 0 || 1;
	const next = () => {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		return (state >>> 0) / 4294967296;
	};
	for (let warm = 0; warm < 8; warm++) next();
	return next;
}

const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/**
 * A session a busy parent could have written: turns, extension state, notes of other agents a fork drops, messages
 * with admission keys or protected delivery a fork rewrites, model and thinking changes, labels, compactions, entries
 * over the store's chunk size, and side branches.
 */
async function buildParent(parent: SessionManager, seed: number): Promise<void> {
	const next = random(seed);
	const turns = 30 + Math.floor(next() * 400);
	await parent.appendMessage({ role: "user", content: `seed ${seed}`, timestamp: 0 });
	for (let turn = 0; turn < turns; turn++) {
		const roll = next();
		if (roll < 0.3)
			await parent.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: `answer ${turn}` }],
				api: "openai-completions",
				provider: "test",
				model: next() < 0.5 ? "model-a" : "model-b",
				usage,
				stopReason: "stop",
				timestamp: turn,
			} as never);
		else if (roll < 0.4) await parent.appendCustomEntry("intercom_inbox", { turn });
		else if (roll < 0.47) await parent.appendCustomEntry("my-extension-state", { turn });
		else if (roll < 0.55)
			await parent.appendCustomMessageEntry(
				"task-completion",
				`child ${turn} done`,
				true,
				{ notification: turn },
				false,
				undefined,
				`admit-${turn}`,
			);
		else if (roll < 0.6)
			await parent.appendCustomMessageEntry(
				"atomic:protected-streaming-reconciliation",
				`recon ${turn}`,
				false,
				undefined,
				false,
				{
					delivery: "steer",
				},
			);
		else if (roll < 0.66) await parent.appendCustomMessageEntry("intercom_message", `note ${turn}`, true, { turn });
		else if (roll < 0.69) await parent.appendModelChange("test", `model-${turn}`);
		else if (roll < 0.71) await parent.appendThinkingLevelChange(next() < 0.5 ? "high" : "low");
		else if (roll < 0.74) {
			const target = parent.getEntries()[Math.floor(next() * parent.getEntries().length)]!;
			await parent.appendLabelChange(target.id, next() < 0.8 ? `label ${turn}` : undefined);
		} else if (roll < 0.75) {
			const kept = parent.getBranch().at(-1 - Math.floor(next() * 3))!;
			await parent.appendCompaction(`summary ${turn}`, kept.id, 100, {
				strategy: "verbatim-lines",
				promptVersion: 7,
				parameters: { query: "compact" },
				form: "compacted",
				stats: {
					linesBefore: 1,
					linesDeleted: 1,
					linesKept: 0,
					rangeCount: 0,
					tokensBefore: 100,
					tokensAfter: 0,
					percentReduction: 100,
				},
			} as never);
		} else if (roll < 0.78) {
			const branch = parent.getBranch();
			await parent.branch(branch[Math.floor(next() * branch.length)]!.id);
		} else if (roll < 0.785)
			await parent.appendMessage({
				role: "user",
				content: `large ${turn} ${"x".repeat(1024 * 1024 + 10)}`,
				timestamp: turn,
			});
		else await parent.appendMessage({ role: "user", content: `turn ${turn}`, timestamp: turn });
	}
}

/** A child's entries, with the label records a fork writes anew compared by what they label. */
function stored(child: SessionManager): unknown[] {
	return child
		.getEntries()
		.map((entry: SessionEntry) =>
			entry.type === "label" ? { type: "label", targetId: entry.targetId, label: entry.label } : entry,
		);
}

test.each(Array.from({ length: 24 }, (_, index) => index + 1))(
	"a fork of a live session, built from the entries its manager holds, stores the entries a fork read from the store stores (seed %i) (#7133)",
	{ timeout: 120_000 },
	async (seed) => {
		const store = await openStore();
		const parent = await SessionManager.create(store, process.cwd());
		await buildParent(parent, seed);
		const leaves = [parent.getLeafId()!, parent.getBranch().at(-1 - (seed % 5))?.id ?? parent.getLeafId()!];
		for (const leaf of leaves) {
			const held = await parent.captureFork(leaf, { internal: true })();
			const read = await SessionManager.forkContext(store, parent.getSessionId(), leaf, process.cwd());
			assert.deepEqual(stored(held), stored(read));
			assert.deepEqual(stored(await SessionManager.open(store, held.getSessionId())), stored(read));
		}
	},
);

test("a fork of a live session whose held entry was changed in memory stores the entry as the store keeps it (#7133)", async () => {
	const store = await openStore();
	const parent = await SessionManager.create(store, process.cwd());
	await buildParent(parent, 7);
	const message = parent.getEntries().find((entry) => entry.type === "message" && entry.message.role === "user");
	assert.ok(message?.type === "message" && message.message.role === "user");
	const stored0 = message.message.content;
	message.message.content = "changed in memory";
	const held = await parent.captureFork(parent.getLeafId()!, { internal: true })();
	const read = await SessionManager.forkContext(store, parent.getSessionId(), parent.getLeafId()!, process.cwd());
	assert.deepEqual(stored(held), stored(read));
	const copied = held.getEntry(message.id);
	assert.ok(copied?.type === "message" && copied.message.role === "user");
	assert.deepEqual(copied.message.content, stored0);
});

/** How many entry rows the database's threads send back while `body` runs. */
async function entryRowsRead<T>(body: () => Promise<T>): Promise<{ value: T; rows: number }> {
	let rows = 0;
	const count = (answer: unknown): void => {
		if (Array.isArray(answer)) for (const part of answer) count(part);
		else if (answer && typeof answer === "object") {
			if ("entry_json" in answer) rows += 1;
			else for (const part of Object.values(answer)) count(part);
		}
	};
	const interception = interceptConnectionRequests(async (request, send) => {
		const answer = await send(request);
		count(answer);
		return answer;
	});
	try {
		return { value: await body(), rows };
	} finally {
		interception.restore();
	}
}

test("a fork of a live session reads none of the 600 entries its manager holds from the database (#7133)", async () => {
	const store = await openStore();
	const parent = await SessionManager.create(store, process.cwd());
	for (let turn = 0; turn < 600; turn++)
		await parent.appendMessage({ role: "user", content: `turn ${turn} ${"x".repeat(200)}`, timestamp: turn });
	const leaf = parent.getLeafId()!;
	const read = await entryRowsRead(() =>
		SessionManager.forkContext(store, parent.getSessionId(), leaf, process.cwd()),
	);
	assert.ok(read.rows >= 600, `a fork without the parent's manager read ${read.rows} entry rows`);
	const held = await entryRowsRead(() => parent.captureFork(leaf, { internal: true })());
	assert.equal(held.rows, 0);
	assert.deepEqual(stored(held.value), stored(read.value));
});
