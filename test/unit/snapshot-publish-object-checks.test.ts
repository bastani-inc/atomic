import assert from "node:assert/strict";
import { readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import { LocalSnapshotObjectStore } from "../../packages/coding-agent/src/core/snapshot-storage/local.js";
import {
	forkSnapshot,
	initSnapshotWorktree,
	isSnapshotError,
	listSnapshots,
	rollbackSnapshot,
	saveSnapshot,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	prepareTestBase,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

afterEach(() => {
	vi.restoreAllMocks();
	removeSnapshotSandboxes();
});

const SOURCE = "fork-source";
/** More than half of the hour that storage cleanup leaves a new object alone. */
const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

/** How the storage reports the time a new generation's manifest was written. */
type StoreClock =
	/** Its clock reads two hours after the objects' last stamps. */
	| "ahead"
	/** It reports no clock on writes; the manifest's own time, two hours after those stamps, is read back. */
	| "manifest-time"
	/** It reports no clock on writes and can't say when the manifest was written either. */
	| "unknown";

/**
 * A storage whose writes report `clock`, with `beforePublish` run once, right after the first manifest it writes from
 * now on: the new generation's, after every object was stamped and before the head moves.
 */
function publishWith(clock: StoreClock, beforePublish: () => void = () => {}): void {
	const putIfAbsent = LocalSnapshotObjectStore.prototype.putIfAbsent;
	const head = LocalSnapshotObjectStore.prototype.head;
	let published: string | undefined;
	let manifestUnread = false;
	vi.spyOn(LocalSnapshotObjectStore.prototype, "putIfAbsent").mockImplementation(async function (
		this: LocalSnapshotObjectStore,
		...args: Parameters<typeof putIfAbsent>
	) {
		const result = await putIfAbsent.apply(this, args);
		if (published !== undefined || !args[0].startsWith("manifests/")) return result;
		published = args[0];
		beforePublish();
		const { storeNow, ...withoutClock } = result;
		if (clock === "ahead")
			return { ...withoutClock, storeNow: new Date((storeNow ?? new Date()).getTime() + TWO_HOURS_MS) };
		if (clock === "unknown") manifestUnread = true;
		return withoutClock;
	});
	vi.spyOn(LocalSnapshotObjectStore.prototype, "head").mockImplementation(async function (
		this: LocalSnapshotObjectStore,
		...args: Parameters<typeof head>
	) {
		const meta = await head.apply(this, args);
		if (args[0] !== published || meta === undefined) return meta;
		if (manifestUnread) {
			// Only the publish's own look: what reads the generation afterwards finds it.
			manifestUnread = false;
			return undefined;
		}
		if (clock === "manifest-time" && meta.lastModified !== undefined) {
			return { ...meta, lastModified: new Date(meta.lastModified.getTime() + TWO_HOURS_MS) };
		}
		return meta;
	});
}

/** A chain whose generation 1 (and, with `generations: 2`, generation 2) is saved, and generation 1's first data object. */
async function savedChain(generations: 1 | 2 = 1) {
	const sandbox = createSnapshotSandbox("atomic-publish-checks-");
	const mock = createMockMount();
	const common = { snapshots: snapshotSettings(sandbox, mock.controller), agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: SOURCE, ...common });
	writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
	const saved = await saveSnapshot({ cwd: mountA, chain: SOURCE, ...common });
	if (!saved.saved) throw saved.error;
	if (generations === 2) {
		writeImageBlock(init.imagePath, BLOCK * 9, 0xbb);
		assert.equal((await saveSnapshot({ cwd: mountA, chain: SOURCE, ...common })).saved, true);
	}
	const manifest = JSON.parse(
		readFileSync(join(sandbox.storeDir, "manifests", `${saved.snapshotId}.json`), "utf8"),
	) as { diff: { chunks: { dataKey: string }[] } };
	const dataKey = manifest.diff.chunks[0]!.dataKey;
	const dataFile = join(sandbox.storeDir, ...dataKey.split("/"));
	const outcomeOf = (run: Promise<unknown>) =>
		run.then(
			(report) => ({ report: report as { readonly snapshotId?: string; readonly status?: string } }),
			(error: unknown) => ({ error }),
		);
	const headOf = async (chain: string) => (await listSnapshots({ cwd: mountA, chain, ...common })).head;
	return { sandbox, common, dataKey, dataFile, outcomeOf, headOf };
}

/** A fork within one storage of the chain's head, publishing as `publishWith(clock, beforePublish)` sets up. */
async function forkWith(clock: StoreClock, beforePublish: (dataFile: string) => void = () => {}) {
	const env = await savedChain();
	publishWith(clock, () => beforePublish(env.dataFile));
	const outcome = await env.outcomeOf(forkSnapshot({ fromChain: SOURCE, chain: "forked", ...env.common }));
	return { outcome, head: await env.headOf("forked"), dataKey: env.dataKey };
}

/** A rollback to generation 1 into a new folder, publishing as `publishWith(clock, beforePublish)` sets up. */
async function rollbackWith(clock: StoreClock, beforePublish: (dataFile: string) => void = () => {}) {
	const env = await savedChain(2);
	publishWith(clock, () => beforePublish(env.dataFile));
	const outcome = await env.outcomeOf(
		rollbackSnapshot({ cwd: env.sandbox.mount("c"), chain: SOURCE, generation: 1, ...env.common }),
	);
	return { outcome, head: await env.headOf(SOURCE), dataKey: env.dataKey };
}

function corrupt(dataFile: string): void {
	const bytes = readFileSync(dataFile);
	bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
	writeFileSync(dataFile, bytes);
	const stamped = new Date();
	utimesSync(dataFile, stamped, stamped);
}

describe("a fork within one storage checks the objects it re-stamped again before it publishes", () => {
	test("and publishes when they are still there, even when their stamps are older than half the grace period", async () => {
		const { outcome, head } = await forkWith("ahead");
		assert.ok("report" in outcome, String("error" in outcome ? outcome.error : ""));
		assert.equal(head?.snapshotId, outcome.report.snapshotId);
	});

	test("and publishes nothing when one was removed meanwhile, saying the fork can be retried", async () => {
		const { outcome, head, dataKey } = await forkWith("ahead", (dataFile) => rmSync(dataFile));
		assert.ok("error" in outcome, "the fork published");
		const error = outcome.error;
		assert.ok(isSnapshotError(error), String(error));
		assert.equal(error.code, "base-unavailable");
		assert.equal(error.retryable, true);
		assert.equal(
			error.message,
			`Fork target object "${dataKey}" disappeared before head publish; fork aborted safely.`,
		);
		assert.equal(head, undefined);
	});

	test("and publishes nothing when one no longer holds its bytes", async () => {
		const { outcome, head, dataKey } = await forkWith("ahead", corrupt);
		assert.ok("error" in outcome, "the fork published");
		// The store's own refusal reaches the caller as it is.
		const error = outcome.error as { readonly code?: unknown; readonly message?: unknown };
		assert.equal(error.code, "corrupt");
		assert.ok(String(error.message).startsWith(`Checksum mismatch touching "${dataKey}"`), String(error.message));
		assert.equal(head, undefined);
	});
});

describe("with a storage that doesn't report its clock, the time a new generation was written is read from storage", () => {
	test("so a fork still publishes nothing when an object it re-stamped long ago was removed meanwhile", async () => {
		const { outcome, head, dataKey } = await forkWith("manifest-time", (dataFile) => rmSync(dataFile));
		assert.ok("error" in outcome, "the fork published");
		assert.ok(isSnapshotError(outcome.error), String(outcome.error));
		assert.equal(
			outcome.error.message,
			`Fork target object "${dataKey}" disappeared before head publish; fork aborted safely.`,
		);
		assert.equal(head, undefined);
	});

	test("so a rollback still publishes nothing when an object it re-stamped long ago was removed meanwhile", async () => {
		const { outcome, head, dataKey } = await rollbackWith("manifest-time", (dataFile) => rmSync(dataFile));
		assert.ok("error" in outcome, "the rollback published");
		assert.ok(isSnapshotError(outcome.error), String(outcome.error));
		assert.equal(
			outcome.error.message,
			`Rollback object "${dataKey}" disappeared before head CAS; rollback aborted safely.`,
		);
		assert.equal(head?.generation, 2);
	});

	test("and when storage can't say when the new generation was written either, a fork checks every object and publishes", async () => {
		const { outcome, head } = await forkWith("unknown");
		assert.ok("report" in outcome, String("error" in outcome ? outcome.error : ""));
		assert.equal(head?.snapshotId, outcome.report.snapshotId);
	});

	test("and when storage can't say when the new generation was written either, a rollback checks every object and publishes", async () => {
		const { outcome, head } = await rollbackWith("unknown");
		assert.ok("report" in outcome, String("error" in outcome ? outcome.error : ""));
		assert.equal(outcome.report.status, "restored");
		assert.equal(head?.generation, 3);
	});
});
