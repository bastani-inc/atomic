import assert from "node:assert/strict";
import { readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
	forkSnapshot,
	initSnapshotWorktree,
	isSnapshotError,
	listSnapshots,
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

/** Runs right after the store sets a file's times, and right after it next looks at a file. */
const io = vi.hoisted(() => ({
	afterUtimes: undefined as ((path: string) => void) | undefined,
	afterStatOf: undefined as { readonly path: string; readonly run: () => void } | undefined,
}));
vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return {
		...fs,
		utimes: (async (path: Parameters<typeof fs.utimes>[0], atime: Date | number, mtime: Date | number) => {
			await fs.utimes(path, atime, mtime);
			io.afterUtimes?.(String(path));
		}) as typeof fs.utimes,
		stat: (async (path: Parameters<typeof fs.stat>[0], options?: Parameters<typeof fs.stat>[1]) => {
			const stats = await fs.stat(path, options);
			const hook = io.afterStatOf;
			if (hook && String(path) === hook.path) {
				io.afterStatOf = undefined;
				hook.run();
			}
			return stats;
		}) as typeof fs.stat,
	};
});

afterEach(() => {
	io.afterUtimes = undefined;
	io.afterStatOf = undefined;
	removeSnapshotSandboxes();
});

const SOURCE = "fork-source";
/** Longer ago than half of the hour that storage cleanup leaves a new object alone. */
const TWO_HOURS_AGO = () => new Date(Date.now() - 2 * 60 * 60 * 1000);

/**
 * A fork within one storage of a chain's head, with `afterStamp` run once, right after the fork re-stamps one of the
 * generation's data objects in place, before it publishes.
 */
async function forkWith(afterStamp: (dataFile: string) => void) {
	const sandbox = createSnapshotSandbox("atomic-fork-publish-");
	const mock = createMockMount();
	const common = { snapshots: snapshotSettings(sandbox, mock.controller), agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: SOURCE, ...common });
	writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
	const saved = await saveSnapshot({ cwd: mountA, chain: SOURCE, ...common });
	if (!saved.saved) throw saved.error;
	const manifest = JSON.parse(
		readFileSync(join(sandbox.storeDir, "manifests", `${saved.snapshotId}.json`), "utf8"),
	) as { diff: { chunks: { dataKey: string }[] } };
	const dataKey = manifest.diff.chunks[0]!.dataKey;
	const dataFile = join(sandbox.storeDir, ...dataKey.split("/"));
	// The re-stamp sets the object's times and then reads them back; `afterStamp` runs once that read is done.
	io.afterUtimes = (path) => {
		if (path !== dataFile) return;
		io.afterUtimes = undefined;
		io.afterStatOf = { path, run: () => afterStamp(path) };
	};
	const outcome = await forkSnapshot({ fromChain: SOURCE, chain: "forked", ...common }).then(
		(report) => ({ report }),
		(error: unknown) => ({ error }),
	);
	const head = (await listSnapshots({ cwd: mountA, chain: "forked", ...common })).head;
	return { outcome, head, dataKey };
}

describe("a fork within one storage checks the objects it re-stamped again before it publishes", () => {
	test("and publishes when they are still there, even when their stamps are older than half the grace period", async () => {
		const { outcome, head } = await forkWith((dataFile) => utimesSync(dataFile, TWO_HOURS_AGO(), TWO_HOURS_AGO()));
		assert.ok("report" in outcome, String("error" in outcome ? outcome.error : ""));
		assert.equal(head?.snapshotId, outcome.report.snapshotId);
	});

	test("and publishes nothing when one was removed meanwhile, saying the fork can be retried", async () => {
		const { outcome, head, dataKey } = await forkWith((dataFile) => rmSync(dataFile));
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
		const { outcome, head, dataKey } = await forkWith((dataFile) => {
			const bytes = readFileSync(dataFile);
			bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
			writeFileSync(dataFile, bytes);
			utimesSync(dataFile, TWO_HOURS_AGO(), TWO_HOURS_AGO());
		});
		assert.ok("error" in outcome, "the fork published");
		// The store's own refusal reaches the caller as it is.
		const error = outcome.error as { readonly code?: unknown; readonly message?: unknown };
		assert.equal(error.code, "corrupt");
		assert.ok(String(error.message).startsWith(`Checksum mismatch touching "${dataKey}"`), String(error.message));
		assert.equal(head, undefined);
	});
});
