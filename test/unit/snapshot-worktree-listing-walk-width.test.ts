/**
 * How many folders the in-process worktree listing walk reads at once, and what it does when one fails: it never reads
 * more than 16 folders at once, so a large worktree can't use up the process's file descriptors; after a folder fails it
 * starts reading no other; and it rejects only once every folder it was reading is done. Opening a folder below the
 * top waits at a gate the test opens, so what the walk has started is counted, not timed.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";

/** The walk's reads of folders below the top: started, still going, and the gate their opening waits at. */
const walk = vi.hoisted(() => {
	const state = {
		top: undefined as string | undefined,
		started: 0,
		reading: 0,
		mostReading: 0,
		failFirst: false,
		failedAfter: undefined as number | undefined,
		gate: Promise.resolve(),
		open: () => {},
		closeGate() {
			state.gate = new Promise<void>((resolve) => {
				state.open = resolve;
			});
		},
	};
	return state;
});

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const opendir = (async (
		path: Parameters<typeof actual.opendir>[0],
		options?: Parameters<typeof actual.opendir>[1],
	) => {
		if (String(path) === walk.top) return actual.opendir(path, options);
		walk.started += 1;
		walk.reading += 1;
		walk.mostReading = Math.max(walk.mostReading, walk.reading);
		let iterating = false;
		try {
			if (walk.failFirst && walk.started === 1) {
				// Fails once a folder opened beside it has reached the gate.
				while (walk.reading < 2) await new Promise((resolve) => setImmediate(resolve));
				walk.failedAfter = walk.started;
				throw Object.assign(new Error(`EACCES: permission denied, opendir '${String(path)}'`), { code: "EACCES" });
			}
			await walk.gate;
			const dir = await actual.opendir(path, options);
			iterating = true;
			return {
				async *[Symbol.asyncIterator]() {
					try {
						for await (const entry of dir) yield entry;
					} finally {
						walk.reading -= 1;
					}
				},
			};
		} finally {
			if (!iterating) walk.reading -= 1;
		}
	}) as unknown as typeof actual.opendir;
	return { ...actual, opendir, default: { ...actual, opendir } };
});

const { readWorktreeListingInProcess } = await import(
	"../../packages/coding-agent/src/core/snapshots/worktree-changes.js"
);

const roots: string[] = [];

afterEach(() => {
	walk.open();
	Object.assign(walk, {
		top: undefined,
		started: 0,
		reading: 0,
		mostReading: 0,
		failFirst: false,
		failedAfter: undefined,
		gate: Promise.resolve(),
	});
	while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

/** A worktree of `folders` sibling folders, each holding two files; the walk's opening of them waits at the gate. */
function wideWorktree(folders: number): string {
	const root = mkdtempSync(join(tmpdir(), "atomic-worktree-walk-width-"));
	roots.push(root);
	for (let index = 0; index < folders; index += 1) {
		mkdirSync(join(root, `pkg-${index}`));
		writeFileSync(join(root, `pkg-${index}`, "a.ts"), "a");
		writeFileSync(join(root, `pkg-${index}`, "b.ts"), "b");
	}
	walk.top = root;
	walk.closeGate();
	return root;
}

/** Lets callbacks and promise jobs already queued run, `turns` times over. */
async function settle(turns = 5): Promise<void> {
	for (let turn = 0; turn < turns; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

async function until(condition: () => boolean): Promise<void> {
	while (!condition()) await new Promise((resolve) => setImmediate(resolve));
}

describe("the in-process worktree listing walk", () => {
	test("reads 16 folders at once and no more, however many there are", async () => {
		const root = wideWorktree(40);

		const listing = readWorktreeListingInProcess(root);
		await until(() => walk.started > 0);
		await settle();
		assert.equal(walk.started, 16, "the folders it started reading while none had finished");

		walk.open();
		await listing;
		assert.equal(walk.started, 40, "it read every folder in the top one");
		assert.equal(walk.mostReading, 16);
	});

	test("after a folder fails, starts reading no other, and rejects only once the folders it was reading are done", async () => {
		const root = wideWorktree(40);
		walk.failFirst = true;

		let settled = false;
		const listing = readWorktreeListingInProcess(root).finally(() => {
			settled = true;
		});
		listing.catch(() => {});
		await until(() => walk.failedAfter !== undefined);
		await settle();
		assert.equal(settled, false, "it rejected while other folders were still being read");
		const startedBeforeFailure = walk.started;

		walk.open();
		await assert.rejects(listing, (error: NodeJS.ErrnoException) => error.code === "EACCES");
		assert.equal(walk.reading, 0);
		assert.equal(walk.started, startedBeforeFailure, "it started reading folders after one failed");
	});
});
