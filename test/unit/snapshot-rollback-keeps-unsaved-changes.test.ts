import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	initSnapshotWorktree,
	isSnapshotError,
	listSnapshots,
	quoteShellWord,
	readChainMarker,
	resolveWorktreeStateDir,
	restoreSnapshot,
	rollbackSnapshot,
	type SnapshotError,
	saveSnapshot,
	writeChainMarker,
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
	removeSnapshotSandboxes();
});

const CHAIN = "keep-local";

/** Worktree A at generation 2 of the chain, with changes no save holds: in its image and in its files. */
async function changedAtHead() {
	const sandbox = createSnapshotSandbox("atomic-rollback-keep-");
	const mock = createMockMount();
	const common = { snapshots: snapshotSettings(sandbox, mock.controller), agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
	assert.equal((await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common })).saved, true);
	writeImageBlock(init.imagePath, BLOCK * 5, 0xbb);
	const second = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common });
	assert.equal(second.saved, true);
	if (!second.saved) throw new Error("unreachable");
	await new Promise((resolve) => setTimeout(resolve, 20));
	writeImageBlock(init.imagePath, BLOCK * 8, 0xdd);
	writeFileSync(join(mountA, "unsaved.txt"), "not saved yet");
	const forkAdvice = `Run \`atomic snapshots fork --new-chain --worktree ${quoteShellWord(mountA)}\` to save local edits on a new chain, `;
	return { sandbox, common, mountA, imageA: init.imagePath, generation2: second.snapshotId, forkAdvice };
}

async function refusal(run: Promise<unknown>): Promise<SnapshotError> {
	const error = await run.then(
		() => assert.fail("it went ahead"),
		(caught: unknown) => caught,
	);
	assert.ok(isSnapshotError(error), String(error));
	return error;
}

describe("a rollback over unsaved changes of a worktree at the head", () => {
	test("refuses, offering to fork them or force that rollback, and reports no move of the head", async () => {
		const env = await changedAtHead();

		const error = await refusal(rollbackSnapshot({ cwd: env.mountA, chain: CHAIN, generation: 1, ...env.common }));

		assert.equal(error.code, "chain-conflict");
		assert.equal(error.conflict, undefined);
		assert.equal(error.headGeneration, undefined);
		assert.equal(error.expectedGeneration, undefined);
		assert.equal(
			error.message,
			`Local worktree image "${env.imageA}" has unsaved changes or belongs to another state; keeping local files unchanged. ` +
				`${env.forkAdvice}or \`atomic snapshots rollback --chain ${CHAIN} --generation 1 --worktree ${quoteShellWord(env.mountA)} --force\` ` +
				"(force: true) to discard local edits and roll back.",
		);
		assert.equal((await listSnapshots({ cwd: env.mountA, chain: CHAIN, ...env.common })).head?.generation, 2);
	});

	test("named by snapshot ID, offers that rollback by the same ID", async () => {
		const env = await changedAtHead();
		const generations = (await listSnapshots({ cwd: env.mountA, chain: CHAIN, ...env.common })).generations;
		const first = generations.find((record) => record.generation === 1)!.snapshotId;

		const error = await refusal(
			rollbackSnapshot({ cwd: env.mountA, chain: CHAIN, snapshotId: first, ...env.common }),
		);

		assert.ok(
			error.message.endsWith(
				`or \`atomic snapshots rollback --chain ${CHAIN} --snapshot ${first} --worktree ${quoteShellWord(env.mountA)} --force\` ` +
					"(force: true) to discard local edits and roll back.",
			),
			error.message,
		);
	});

	test("whose record keeps no image stamp is refused after the image is detached, with the same advice", async () => {
		const env = await changedAtHead();
		const { stateDir } = await resolveWorktreeStateDir(env.common.snapshots.imageDir, env.mountA);
		const { imageStamp: _dropped, ...withoutStamp } = (await readChainMarker(stateDir))!;
		await writeChainMarker(stateDir, withoutStamp);

		const error = await refusal(rollbackSnapshot({ cwd: env.mountA, chain: CHAIN, generation: 1, ...env.common }));

		assert.equal(error.code, "chain-conflict");
		assert.equal(error.conflict, undefined);
		assert.equal(
			error.message,
			`Local worktree image "${env.imageA}" had uncommitted writes flushed on unmount or changed during staging; keeping local files unchanged. ` +
				`${env.forkAdvice}or \`atomic snapshots rollback --chain ${CHAIN} --generation 1 --worktree ${quoteShellWord(env.mountA)} --force\` ` +
				"(force: true) to discard local edits and roll back.",
		);
	});
});

describe("a restore over unsaved changes of a worktree behind the head", () => {
	test("still offers to fork them or force the restore, and reports the head that moved", async () => {
		const env = await changedAtHead();
		const mountB = env.sandbox.mount("b");
		const woke = await rollbackSnapshot({ cwd: mountB, chain: CHAIN, generation: 1, force: true, ...env.common });
		assert.equal(woke.status, "restored");
		if (woke.status !== "restored") throw new Error("unreachable");
		const head = (await listSnapshots({ cwd: mountB, chain: CHAIN, ...env.common })).head!;
		assert.equal(head.generation, 3);
		// A's own changes: its record says generation 2, and the chain moved on to 3.
		const error = await refusal(restoreSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common }));

		assert.equal(error.code, "chain-conflict");
		assert.equal(error.conflict, "head-advanced");
		assert.equal(error.headGeneration, 3);
		assert.equal(error.expectedGeneration, 2);
		assert.equal(
			error.message,
			`Local worktree image "${env.imageA}" has unsaved changes or belongs to another state; keeping local files unchanged. ` +
				`Chain "${CHAIN}" moved on to generation 3 (saved ${head.updatedAt} from another worktree or machine) since this worktree's generation 2. ` +
				`${env.forkAdvice}or \`atomic snapshots restore --chain ${CHAIN} --into ${quoteShellWord(env.mountA)} --force\` ` +
				"(force: true) to discard local edits and restore.",
		);
	});
});
