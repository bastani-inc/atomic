import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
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
	readImageSlice,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

afterEach(() => {
	vi.useRealTimers();
	removeSnapshotSandboxes();
});

const CHAIN = "publish-checks";
/** Longer than half of the hour that storage cleanup leaves a new object alone. */
const LONG_ROLLBACK_MS = 2 * 60 * 60 * 1000;

/**
 * A chain at generation 2, and a rollback to generation 1 into a new folder whose mount takes longer than half an hour,
 * as the store's clock sees it, with `whileMounted` run as the image is mounted.
 */
async function longRollback(whileMounted: (dataFile: string) => void) {
	const sandbox = createSnapshotSandbox("atomic-rollback-publish-");
	const mock = createMockMount();
	const common = { snapshots: snapshotSettings(sandbox, mock.controller), agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
	const first = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common });
	if (!first.saved) throw first.error;
	writeImageBlock(init.imagePath, BLOCK * 5, 0xbb);
	assert.equal((await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common })).saved, true);
	const manifest = JSON.parse(
		readFileSync(join(sandbox.storeDir, "manifests", `${first.snapshotId}.json`), "utf8"),
	) as { diff: { chunks: { dataKey: string }[] } };
	const dataKey = manifest.diff.chunks[0]!.dataKey;
	const dataFile = join(sandbox.storeDir, ...dataKey.split("/"));

	const mountC = sandbox.mount("c");
	const mount = mock.controller.mount.bind(mock.controller);
	mock.controller.mount = async (context) => {
		await mount(context);
		if (context.mountPoint !== mountC) return;
		vi.setSystemTime(Date.now() + LONG_ROLLBACK_MS);
		whileMounted(dataFile);
	};
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(Date.now());
	const outcome = await rollbackSnapshot({ cwd: mountC, chain: CHAIN, generation: 1, ...common }).then(
		(report) => ({ report }),
		(error: unknown) => ({ error }),
	);
	vi.useRealTimers();
	const head = (await listSnapshots({ cwd: mountA, chain: CHAIN, ...common })).head;
	return { outcome, head, dataKey };
}

describe("a rollback that ran longer than half of storage cleanup's grace period", () => {
	test("checks the generation's objects again before it publishes, and publishes when they are still there", async () => {
		const { outcome, head } = await longRollback(() => {});
		assert.ok("report" in outcome, String("error" in outcome ? outcome.error : ""));
		assert.equal(outcome.report.status, "restored");
		if (outcome.report.status !== "restored") throw new Error("unreachable");
		assert.deepEqual(readImageSlice(outcome.report.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xaa));
		assert.equal(head?.generation, 3);
	});

	test("publishes nothing when an object of the generation was removed meanwhile", async () => {
		const { outcome, head, dataKey } = await longRollback((dataFile) => rmSync(dataFile));
		assert.ok("error" in outcome, "the rollback published");
		const error = outcome.error;
		assert.ok(isSnapshotError(error), String(error));
		assert.equal(error.code, "base-unavailable");
		assert.equal(error.retryable, false);
		assert.equal(error.message, `Rollback object "${dataKey}" disappeared before head CAS; rollback aborted safely.`);
		assert.equal(head?.generation, 2);
	});

	test("publishes nothing when an object of the generation no longer holds its bytes", async () => {
		const { outcome, head, dataKey } = await longRollback((dataFile) => {
			const bytes = readFileSync(dataFile);
			bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
			writeFileSync(dataFile, bytes);
		});
		assert.ok("error" in outcome, "the rollback published");
		const error = outcome.error;
		assert.ok(isSnapshotError(error), String(error));
		assert.equal(error.code, "corrupt");
		assert.ok(error.message.startsWith(`Checksum mismatch touching "${dataKey}"`), error.message);
		assert.equal(head?.generation, 2);
	});
});
