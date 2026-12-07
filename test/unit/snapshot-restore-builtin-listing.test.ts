import assert from "node:assert/strict";
import { readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
	initSnapshotWorktree,
	isSnapshotError,
	readChainMarker,
	resolveWorktreeStateDir,
	rollbackSnapshot,
	type SnapshotError,
	type SnapshotMountController,
	saveSnapshot,
	snapshotHead,
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	mountFolderOlderThanRestore,
	prepareTestBase,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

const hooks = vi.hoisted(() => ({
	format: undefined as "vhdx-ntfs" | "apfs-sparseimage" | undefined,
	defaultController: undefined as SnapshotMountController | undefined,
	sourceMountDir: undefined as string | undefined,
	failReadStampPath: undefined as string | undefined,
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/worktree-changes.js", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/worktree-changes.js")>();
	return {
		...real,
		worktreeMatchesRecordedListing: (
			mountPoint: string,
			recorded: Parameters<typeof real.worktreeMatchesRecordedListing>[1],
			options?: Parameters<typeof real.worktreeMatchesRecordedListing>[2],
		) =>
			hooks.sourceMountDir !== undefined && mountPoint.includes(".atomic-image-check-")
				? real.worktreeMatchesRecordedListing(hooks.sourceMountDir, recorded, options)
				: real.worktreeMatchesRecordedListing(mountPoint, recorded, options),
	};
});

vi.mock("../../packages/coding-agent/src/core/snapshots/image-platform.js", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/image-platform.js")>();
	return {
		...real,
		platformImageFormat: () => hooks.format ?? real.platformImageFormat(),
		resolveMountController: (options: Parameters<typeof real.resolveMountController>[0]) =>
			options.mountController === undefined &&
			options.mountHelper === undefined &&
			hooks.defaultController !== undefined
				? hooks.defaultController
				: real.resolveMountController(options),
		assignWorktreeImageIdentity: async (options: Parameters<typeof real.assignWorktreeImageIdentity>[0]) => {
			if (hooks.format !== undefined) return;
			return real.assignWorktreeImageIdentity(options);
		},
		readBackingFileStamp: async (imagePath: string) => {
			if (hooks.failReadStampPath !== undefined && imagePath === hooks.failReadStampPath) {
				throw Object.assign(new Error("EACCES: cannot read image stamp"), { code: "EACCES" });
			}
			return real.readBackingFileStamp(imagePath);
		},
		attachImageReadOnly: async (
			imagePath: string,
			format: Parameters<typeof real.attachImageReadOnly>[1],
			mountPoint: string,
			signal: AbortSignal | undefined,
		) => {
			if (hooks.sourceMountDir !== undefined) {
				return { root: mountPoint, detach: async () => {} };
			}
			return real.attachImageReadOnly(imagePath, format, mountPoint, signal);
		},
	};
});

afterEach(() => {
	hooks.format = undefined;
	hooks.defaultController = undefined;
	hooks.sourceMountDir = undefined;
	hooks.failReadStampPath = undefined;
	removeSnapshotSandboxes();
});

const CHAIN = "builtin-dynamic-image";

async function refusal(run: Promise<unknown>): Promise<SnapshotError> {
	const error = await run.then(
		() => assert.fail("expected refusal"),
		(caught: unknown) => caught,
	);
	assert.ok(isSnapshotError(error), String(error));
	return error;
}

async function twoGenerationWorktree(format: "vhdx-ntfs" | "apfs-sparseimage", prefix: string) {
	const sandbox = createSnapshotSandbox(prefix);
	const mock = createMockMount();
	const counts = { mount: 0, unmount: 0 };
	const wrappedController: SnapshotMountController = {
		...mock.controller,
		async mount(request) {
			counts.mount += 1;
			return mock.controller.mount(request);
		},
		async unmount(request) {
			counts.unmount += 1;
			return mock.controller.unmount(request);
		},
	};
	hooks.format = format;
	hooks.defaultController = wrappedController;

	const { mountController: _omit, ...builtInSnapshots } = snapshotSettings(sandbox, wrappedController);
	const common = { snapshots: builtInSnapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, wrappedController);
	const mountA = sandbox.mount("a");
	await mountFolderOlderThanRestore(mountA);
	hooks.sourceMountDir = mountA;

	const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	const gen1File = join(mountA, "gen1.txt");
	writeFileSync(gen1File, "gen1");
	const past = new Date(Math.floor((Date.now() - 10_000) / 1000) * 1000);
	utimesSync(gen1File, past, past);
	utimesSync(mountA, past, past);
	writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
	const first = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common });
	assert.equal(first.saved, true);
	if (!first.saved) throw new Error("unreachable");
	assert.equal(first.generation, 1);

	const gen2File = join(mountA, "gen2.txt");
	writeFileSync(gen2File, "gen2");
	utimesSync(gen2File, past, past);
	utimesSync(mountA, past, past);
	writeImageBlock(init.imagePath, BLOCK * 5, 0xbb);
	const second = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common });
	assert.equal(second.saved, true);
	if (!second.saved) throw new Error("unreachable");
	assert.equal(second.generation, 2);

	return { sandbox, mock, counts, common, mountA, imagePath: init.imagePath };
}

describe("built-in Windows and macOS restore listing guard", () => {
	test("allows a clean mounted image whose recorded size grew with the same dev/ino to reach the read-only listing check", async () => {
		const env = await twoGenerationWorktree("vhdx-ntfs", "atomic-builtin-grow-");
		const { stateDir } = await resolveWorktreeStateDir(env.common.snapshots.imageDir, env.mountA);
		const marker = (await readChainMarker(stateDir))!;
		assert.ok(marker.imageStamp && marker.worktreeListingDigest);
		await writeChainMarker(stateDir, {
			...marker,
			imageStamp: { ...marker.imageStamp, size: String(BigInt(marker.imageStamp.size) - BigInt(BLOCK)) },
		});

		const rolled = await rollbackSnapshot({ cwd: env.mountA, chain: CHAIN, generation: 1, ...env.common });
		assert.equal(rolled.status, "restored");
		if (rolled.status !== "restored") throw new Error("unreachable");
		assert.equal(rolled.generation, 3);
	});

	test("still refuses up front without detaching when the backing file inode was replaced", async () => {
		const env = await twoGenerationWorktree("apfs-sparseimage", "atomic-builtin-inode-");
		const copy = readFileSync(env.imagePath);
		renameSync(env.imagePath, join(env.sandbox.root, "kept-original.sparseimage"));
		writeFileSync(env.imagePath, copy);

		const mountsBefore = env.counts.mount;
		const unmountsBefore = env.counts.unmount;
		const error = await refusal(rollbackSnapshot({ cwd: env.mountA, chain: CHAIN, generation: 1, ...env.common }));
		assert.equal(error.code, "chain-conflict");
		assert.equal(env.counts.unmount, unmountsBefore, "no detach before refusing");
		assert.equal(env.counts.mount, mountsBefore, "no remount before refusing");
	});

	test("refuses without mounting a detached worktree whose backing image identity cannot be read", async () => {
		const env = await twoGenerationWorktree("vhdx-ntfs", "atomic-detached-unreadable-");
		env.mock.mounted.delete(env.mountA);
		rmSync(join(env.mountA, "gen1.txt"), { force: true });
		rmSync(join(env.mountA, "gen2.txt"), { force: true });
		hooks.failReadStampPath = env.imagePath;

		const mountsBefore = env.counts.mount;
		const unmountsBefore = env.counts.unmount;
		const error = await refusal(rollbackSnapshot({ cwd: env.mountA, chain: CHAIN, generation: 1, ...env.common }));
		assert.equal(error.code, "chain-conflict");
		assert.equal(env.counts.mount, mountsBefore, "must not mount when live identity is unreadable");
		assert.equal(env.counts.unmount, unmountsBefore, "must not unmount");
	});

	test("snapshotHead detects an unflushed mounted edit even when the backing image stamp has not moved, and fails closed if isMounted throws", async () => {
		for (const format of ["vhdx-ntfs", "apfs-sparseimage"] as const) {
			const env = await twoGenerationWorktree(format, `atomic-head-mounted-${format}-`);
			const clean = await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common });
			assert.equal(clean.saved, true, `${format}: clean mounted worktree reports saved`);

			// Write a file inside the mounted folder WITHOUT touching the backing image file's stamp
			// (modelling a dirty write sitting in the OS page cache before writeback).
			writeFileSync(join(env.mountA, "unflushed.txt"), "dirty in page cache\n");
			const dirty = await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common });
			assert.equal(
				dirty.saved,
				false,
				`${format}: snapshotHead must not report saved: true over an unflushed mounted edit`,
			);

			// Restore clean files, then make isMounted throw: unknown mount state on a built-in mount must fail closed
			// as unverified rather than trusting an unsynced backing image stamp.
			rmSync(join(env.mountA, "unflushed.txt"), { force: true });
			const originalIsMounted = hooks.defaultController!.isMounted;
			hooks.defaultController = {
				...hooks.defaultController!,
				isMounted: async () => {
					throw new Error("mount table unreadable");
				},
			};
			try {
				const unknown = await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common });
				assert.equal(unknown.saved, false, `${format}: unknown mount state must fail closed`);
				assert.equal(unknown.omitted?.[0]?.reason, "unverified", JSON.stringify(unknown));
				assert.deepEqual(unknown.changedPaths, []);
			} finally {
				hooks.defaultController = { ...hooks.defaultController!, isMounted: originalIsMounted };
			}

			// Drop worktreeListingDigest while mounted: without a listing, snapshotHead must report unverified rather
			// than trusting the unsynced backing image stamp.
			const { stateDir } = await resolveWorktreeStateDir(env.common.snapshots.imageDir, env.mountA);
			const marker = (await readChainMarker(stateDir))!;
			const { worktreeListingDigest: _d, worktreeListingFixedAt: _f, ...withoutListing } = marker;
			await writeChainMarker(stateDir, withoutListing);
			const noBaseline = await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common });
			assert.equal(noBaseline.saved, false, `${format}: missing listing while mounted must not trust imageStamp`);
			assert.equal(noBaseline.omitted?.[0]?.reason, "unverified", JSON.stringify(noBaseline));
			assert.deepEqual(noBaseline.changedPaths, []);
		}
	});
});
