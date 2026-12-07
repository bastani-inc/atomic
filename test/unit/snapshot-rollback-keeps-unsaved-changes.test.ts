import assert from "node:assert/strict";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	forkSnapshot,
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
	mountFolderOlderThanRestore,
	prepareTestBase,
	recordImageDigestOf,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

afterEach(() => {
	removeSnapshotSandboxes();
});

const CHAIN = "keep-local";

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
		assert.equal(error.headUpdatedAt, undefined);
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

		assert.equal(error.code, "chain-conflict");
		assert.equal(error.conflict, undefined);
		assert.ok(
			error.message.endsWith(
				`or \`atomic snapshots rollback --chain ${CHAIN} --snapshot ${first} --worktree ${quoteShellWord(env.mountA)} --force\` ` +
					"(force: true) to discard local edits and roll back.",
			),
			error.message,
		);
	});

	test("to the current head generation or snapshot ID, offers forcing that rollback instead of a restore", async () => {
		const env = await changedAtHead();

		const byGen = await refusal(rollbackSnapshot({ cwd: env.mountA, chain: CHAIN, generation: 2, ...env.common }));
		assert.equal(byGen.code, "chain-conflict");
		assert.equal(byGen.conflict, undefined);
		assert.equal(
			byGen.message,
			`"${env.mountA}" already holds generation 2 of chain "${CHAIN}", and it has unsaved changes; nothing was restored, ` +
				`and its files are as they were. Run \`atomic snapshots save --worktree ${quoteShellWord(env.mountA)} --chain ${CHAIN}\` to keep ` +
				`them in this chain, \`atomic snapshots fork --new-chain --worktree ${quoteShellWord(env.mountA)}\` to keep them on a new chain, ` +
				`or \`atomic snapshots rollback --chain ${CHAIN} --generation 2 --worktree ${quoteShellWord(env.mountA)} --force\` ` +
				"(force: true) to discard them and restore generation 2.",
		);

		const bySnap = await refusal(
			rollbackSnapshot({ cwd: env.mountA, chain: CHAIN, snapshotId: env.generation2, ...env.common }),
		);
		assert.equal(bySnap.code, "chain-conflict");
		assert.equal(bySnap.conflict, undefined);
		assert.equal(
			bySnap.message,
			`"${env.mountA}" already holds generation 2 of chain "${CHAIN}", and it has unsaved changes; nothing was restored, ` +
				`and its files are as they were. Run \`atomic snapshots save --worktree ${quoteShellWord(env.mountA)} --chain ${CHAIN}\` to keep ` +
				`them in this chain, \`atomic snapshots fork --new-chain --worktree ${quoteShellWord(env.mountA)}\` to keep them on a new chain, ` +
				`or \`atomic snapshots rollback --chain ${CHAIN} --snapshot ${env.generation2} --worktree ${quoteShellWord(env.mountA)} --force\` ` +
				"(force: true) to discard them and restore generation 2.",
		);
	});

	test("when writes flush during unmount, refuses after detach with the rollback advice and no head-advanced conflict", async () => {
		const sandbox = createSnapshotSandbox("atomic-rollback-flush-");
		const mountA = sandbox.mount("a");
		const mock = createMockMount();
		const wrappedController = {
			...mock.controller,
			async unmount(request: Parameters<typeof mock.controller.unmount>[0]) {
				const result = await mock.controller.unmount(request);
				if (request.mountPoint === mountA) writeImageBlock(request.imagePath, BLOCK * 8, 0xdd);
				return result;
			},
		};
		const common = { snapshots: snapshotSettings(sandbox, wrappedController), agentDir: sandbox.agentDir, env: {} };
		const prepared = await prepareTestBase(sandbox, wrappedController);
		const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
		writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
		assert.equal((await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common })).saved, true);
		writeImageBlock(init.imagePath, BLOCK * 5, 0xbb);
		assert.equal((await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common })).saved, true);
		recordImageDigestOf((await resolveWorktreeStateDir(common.snapshots.imageDir, mountA)).stateDir);
		const forkAdvice = `Run \`atomic snapshots fork --new-chain --worktree ${quoteShellWord(mountA)}\` to save local edits on a new chain, `;

		const error = await refusal(rollbackSnapshot({ cwd: mountA, chain: CHAIN, generation: 1, ...common }));

		assert.equal(error.code, "chain-conflict");
		assert.equal(error.conflict, undefined);
		assert.equal(error.headGeneration, undefined);
		assert.equal(error.expectedGeneration, undefined);
		assert.equal(
			error.message,
			`Local worktree image "${init.imagePath}" had uncommitted writes flushed on unmount or changed during staging; keeping local files unchanged. ` +
				`${forkAdvice}or \`atomic snapshots rollback --chain ${CHAIN} --generation 1 --worktree ${quoteShellWord(mountA)} --force\` ` +
				"(force: true) to discard local edits and roll back.",
		);
	});

	test("whose record keeps no image stamp refuses up front before any detach or remount, whether files changed or not", async () => {
		for (const dirtyFiles of [true, false]) {
			const sandbox = createSnapshotSandbox("atomic-rollback-nostamp-");
			const mock = createMockMount();
			const counts = { mount: 0, unmount: 0 };
			const wrappedController = {
				...mock.controller,
				async mount(request: Parameters<typeof mock.controller.mount>[0]) {
					counts.mount += 1;
					return mock.controller.mount(request);
				},
				async unmount(request: Parameters<typeof mock.controller.unmount>[0]) {
					counts.unmount += 1;
					return mock.controller.unmount(request);
				},
			};
			const common = {
				snapshots: snapshotSettings(sandbox, wrappedController),
				agentDir: sandbox.agentDir,
				env: {},
			};
			const prepared = await prepareTestBase(sandbox, wrappedController);
			const mountA = sandbox.mount("a");
			const init = await initSnapshotWorktree({
				cwd: mountA,
				baseId: prepared.base.baseId,
				chain: CHAIN,
				...common,
			});
			writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
			assert.equal((await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common })).saved, true);
			writeImageBlock(init.imagePath, BLOCK * 5, 0xbb);
			assert.equal((await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common })).saved, true);
			if (dirtyFiles) writeFileSync(join(mountA, "unsaved.txt"), "not saved yet");
			const { stateDir } = await resolveWorktreeStateDir(common.snapshots.imageDir, mountA);
			const { imageStamp: _dropped, ...withoutStamp } = (await readChainMarker(stateDir))!;
			await writeChainMarker(stateDir, withoutStamp);

			const mountsBefore = counts.mount;
			const unmountsBefore = counts.unmount;
			const error = await refusal(rollbackSnapshot({ cwd: mountA, chain: CHAIN, generation: 1, ...common }));

			assert.equal(error.code, "chain-conflict", String(dirtyFiles));
			assert.equal(error.conflict, undefined, String(dirtyFiles));
			assert.equal(counts.unmount, unmountsBefore, "no detach before refusing");
			assert.equal(counts.mount, mountsBefore, "no remount before refusing");
			assert.equal(
				error.message,
				`Local worktree image "${init.imagePath}" has unsaved changes or belongs to another state; keeping local files unchanged. ` +
					`Run \`atomic snapshots fork --new-chain --worktree ${quoteShellWord(mountA)}\` to save local edits on a new chain, ` +
					`or \`atomic snapshots rollback --chain ${CHAIN} --generation 1 --worktree ${quoteShellWord(mountA)} --force\` ` +
					"(force: true) to discard local edits and roll back.",
			);
		}
	});

	test("whose generation-0 record keeps no image stamp refuses restore up front before any detach or remount", async () => {
		const sandbox = createSnapshotSandbox("atomic-restore-gen0-nostamp-");
		const mock = createMockMount();
		const counts = { mount: 0, unmount: 0 };
		const wrappedController = {
			...mock.controller,
			async mount(request: Parameters<typeof mock.controller.mount>[0]) {
				counts.mount += 1;
				return mock.controller.mount(request);
			},
			async unmount(request: Parameters<typeof mock.controller.unmount>[0]) {
				counts.unmount += 1;
				return mock.controller.unmount(request);
			},
		};
		const common = { snapshots: snapshotSettings(sandbox, wrappedController), agentDir: sandbox.agentDir, env: {} };
		const prepared = await prepareTestBase(sandbox, wrappedController);
		const mountA = sandbox.mount("a");
		await mountFolderOlderThanRestore(mountA);
		const initA = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
		const mountB = sandbox.mount("b");
		const initB = await initSnapshotWorktree({ cwd: mountB, baseId: prepared.base.baseId, chain: CHAIN, ...common });
		writeImageBlock(initB.imagePath, BLOCK * 4, 0xaa);
		assert.equal((await saveSnapshot({ cwd: mountB, chain: CHAIN, ...common })).saved, true);
		const { stateDir } = await resolveWorktreeStateDir(common.snapshots.imageDir, mountA);
		const { imageStamp: _dropped, ...withoutStamp } = (await readChainMarker(stateDir))!;
		await writeChainMarker(stateDir, withoutStamp);

		const mountsBefore = counts.mount;
		const unmountsBefore = counts.unmount;
		const error = await refusal(restoreSnapshot({ cwd: mountA, chain: CHAIN, ...common }));

		assert.equal(error.code, "chain-conflict");
		assert.equal(error.conflict, "head-advanced");
		assert.equal(error.headGeneration, 1);
		assert.equal(error.expectedGeneration, 0);
		assert.equal(counts.unmount, unmountsBefore, "no detach before refusing");
		assert.equal(counts.mount, mountsBefore, "no remount before refusing");
		assert.ok(
			error.message.startsWith(
				`Local worktree image "${initA.imagePath}" has unsaved changes or belongs to another state; keeping local files unchanged. `,
			),
			error.message,
		);
	});

	test("whose backing image was replaced by another inode refuses up front even when mounted files match", async () => {
		const sandbox = createSnapshotSandbox("atomic-rollback-replaced-inode-");
		const mock = createMockMount();
		const counts = { mount: 0, unmount: 0 };
		const wrappedController = {
			...mock.controller,
			async mount(request: Parameters<typeof mock.controller.mount>[0]) {
				counts.mount += 1;
				return mock.controller.mount(request);
			},
			async unmount(request: Parameters<typeof mock.controller.unmount>[0]) {
				counts.unmount += 1;
				return mock.controller.unmount(request);
			},
		};
		const common = { snapshots: snapshotSettings(sandbox, wrappedController), agentDir: sandbox.agentDir, env: {} };
		const prepared = await prepareTestBase(sandbox, wrappedController);
		const mountA = sandbox.mount("a");
		const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
		writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
		assert.equal((await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common })).saved, true);
		writeImageBlock(init.imagePath, BLOCK * 5, 0xbb);
		assert.equal((await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common })).saved, true);
		const copy = readFileSync(init.imagePath);
		renameSync(init.imagePath, join(sandbox.root, "kept-original.img"));
		writeFileSync(init.imagePath, copy);

		const mountsBefore = counts.mount;
		const unmountsBefore = counts.unmount;
		const error = await refusal(rollbackSnapshot({ cwd: mountA, chain: CHAIN, generation: 1, ...common }));

		assert.equal(error.code, "chain-conflict");
		assert.equal(error.conflict, undefined);
		assert.equal(counts.unmount, unmountsBefore, "no detach before refusing");
		assert.equal(counts.mount, mountsBefore, "no remount before refusing");
	});

	test("detached worktree with no image stamp or replaced inode refuses without mounting", async () => {
		for (const kind of ["at-head-stampless", "gen0-stampless", "replaced-inode"] as const) {
			const sandbox = createSnapshotSandbox(`atomic-detached-${kind}-`);
			const mock = createMockMount();
			const counts = { mount: 0, unmount: 0 };
			const wrappedController = {
				...mock.controller,
				async mount(request: Parameters<typeof mock.controller.mount>[0]) {
					counts.mount += 1;
					return mock.controller.mount(request);
				},
				async unmount(request: Parameters<typeof mock.controller.unmount>[0]) {
					counts.unmount += 1;
					return mock.controller.unmount(request);
				},
			};
			const common = {
				snapshots: snapshotSettings(sandbox, wrappedController),
				agentDir: sandbox.agentDir,
				env: {},
			};
			const prepared = await prepareTestBase(sandbox, wrappedController);
			const mountA = sandbox.mount("a");
			await mountFolderOlderThanRestore(mountA);
			const initA = await initSnapshotWorktree({
				cwd: mountA,
				baseId: prepared.base.baseId,
				chain: CHAIN,
				...common,
			});

			if (kind === "gen0-stampless") {
				const mountB = sandbox.mount("b");
				const initB = await initSnapshotWorktree({
					cwd: mountB,
					baseId: prepared.base.baseId,
					chain: CHAIN,
					...common,
				});
				writeImageBlock(initB.imagePath, BLOCK * 4, 0xaa);
				assert.equal((await saveSnapshot({ cwd: mountB, chain: CHAIN, ...common })).saved, true);
			} else {
				writeImageBlock(initA.imagePath, BLOCK * 4, 0xaa);
				assert.equal((await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common })).saved, true);
				writeImageBlock(initA.imagePath, BLOCK * 5, 0xbb);
				assert.equal((await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common })).saved, true);
			}

			mock.mounted.delete(mountA);
			if (kind === "replaced-inode") {
				const copy = readFileSync(initA.imagePath);
				renameSync(initA.imagePath, join(sandbox.root, "original.img"));
				writeFileSync(initA.imagePath, copy);
			} else {
				const { stateDir } = await resolveWorktreeStateDir(common.snapshots.imageDir, mountA);
				const { imageStamp: _dropped, ...withoutStamp } = (await readChainMarker(stateDir))!;
				await writeChainMarker(stateDir, withoutStamp);
			}

			const mountsBefore = counts.mount;
			const unmountsBefore = counts.unmount;
			const error = await refusal(
				kind === "gen0-stampless"
					? restoreSnapshot({ cwd: mountA, chain: CHAIN, ...common })
					: rollbackSnapshot({ cwd: mountA, chain: CHAIN, generation: 1, ...common }),
			);

			assert.equal(error.code, "chain-conflict", kind);
			assert.equal(counts.mount, mountsBefore, `${kind}: must not mount an unverified detached image`);
			assert.equal(counts.unmount, unmountsBefore, `${kind}: must not unmount`);
			assert.ok(
				error.message.startsWith(
					`Local worktree image "${initA.imagePath}" has unsaved changes or belongs to another state; keeping local files unchanged. `,
				),
				`${kind}: ${error.message}`,
			);
		}
	});
});

describe("a restore or fork over unsaved changes", () => {
	test("restore behind the head still offers to fork them or force the restore, and reports the head that moved", async () => {
		const env = await changedAtHead();
		const mountB = env.sandbox.mount("b");
		const woke = await rollbackSnapshot({ cwd: mountB, chain: CHAIN, generation: 1, force: true, ...env.common });
		assert.equal(woke.status, "restored");
		if (woke.status !== "restored") throw new Error("unreachable");
		const head = (await listSnapshots({ cwd: mountB, chain: CHAIN, ...env.common })).head!;
		assert.equal(head.generation, 3);
		const error = await refusal(restoreSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common }));

		assert.equal(error.code, "chain-conflict");
		assert.equal(error.conflict, "head-advanced");
		assert.equal(error.headGeneration, 3);
		assert.equal(error.expectedGeneration, 2);
		assert.equal(error.headUpdatedAt, head.updatedAt);
		assert.equal(
			error.message,
			`Local worktree image "${env.imageA}" has unsaved changes or belongs to another state; keeping local files unchanged. ` +
				`Chain "${CHAIN}" moved on to generation 3 (saved ${head.updatedAt} from another worktree or machine) since this worktree's generation 2. ` +
				`${env.forkAdvice}or \`atomic snapshots restore --chain ${CHAIN} --into ${quoteShellWord(env.mountA)} --force\` ` +
				"(force: true) to discard local edits and restore.",
		);
	});

	test("fork --from-chain into a folder with an existing unowned image advises forcing restore of the new chain, with no head-advanced conflict", async () => {
		const env = await changedAtHead();
		const mountB = env.sandbox.mount("b");
		const foreign = join(env.sandbox.imageDir, "existing-for-fork.img");
		writeFileSync(foreign, "someone else's image");

		const error = await refusal(
			forkSnapshot({
				fromChain: CHAIN,
				generation: 1,
				chain: "forked-target",
				into: mountB,
				imagePath: foreign,
				...env.common,
			}),
		);

		assert.equal(error.code, "chain-conflict");
		assert.equal(error.conflict, undefined);
		assert.equal(error.headGeneration, undefined);
		assert.equal(error.expectedGeneration, undefined);
		// The new chain is published before its files go in the folder, so the refusal names it.
		const forked =
			/^Forked chain keep-local generation 1 to the new chain forked-target \((snap-[0-9a-f]+)\), /u.exec(
				error.message,
			)?.[1];
		assert.ok(forked !== undefined, error.message);
		assert.equal(
			error.message,
			`Forked chain ${CHAIN} generation 1 to the new chain forked-target (${forked}), but its files couldn't be put in ${mountB}: ` +
				`Local worktree image "${foreign}" has unsaved changes or belongs to another state; keeping local files unchanged. ` +
				`Run \`atomic snapshots fork --new-chain --worktree ${quoteShellWord(mountB)}\` to save local edits on a new chain, ` +
				`or \`atomic snapshots restore --chain forked-target --into ${quoteShellWord(mountB)} --force\` ` +
				"(force: true) to discard local edits and restore. " +
				`Fix that, then run \`atomic snapshots restore --snapshots --chain forked-target --into ${quoteShellWord(mountB)} ` +
				`--image ${quoteShellWord(foreign)}\`.`,
		);
	});
});
