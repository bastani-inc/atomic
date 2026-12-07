import assert from "node:assert/strict";
import {
	existsSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	initSnapshotWorktree,
	isSnapshotError,
	readChainMarker,
	resolveWorktreeStateDir,
	saveSnapshot,
	snapshotHead,
	snapshotHeadInternal,
	WORKTREE_UNMOUNTED_SINCE_SAVE,
	writeChainMarker,
	writeRestoreMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { pendingSaveMarkerPath } from "../../packages/coding-agent/src/core/snapshots/markers.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	type MockMountOptions,
	mountFolderOlderThanRestore,
	prepareTestBase,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

afterEach(() => {
	removeSnapshotSandboxes();
});

const CHAIN = "head-chain";

/** A worktree set up from a prepared base, in a folder older than the setup, so its listing is recorded. */
async function initialized(mockOptions: MockMountOptions = {}) {
	const sandbox = createSnapshotSandbox("atomic-head-");
	const mock = createMockMount(mockOptions);
	const snapshots = snapshotSettings(sandbox, mock.controller);
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	await mountFolderOlderThanRestore(mountA);
	const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	const { stateDir } = await resolveWorktreeStateDir(sandbox.imageDir, mountA);
	return { sandbox, mock, snapshots, common, prepared, mountA, imageA: init.imagePath, stateDir };
}

async function savedChain(mockOptions: MockMountOptions = {}) {
	const env = await initialized(mockOptions);
	writeImageBlock(env.imageA, BLOCK * 4, 0xaa);
	writeFileSync(join(env.mountA, "a.txt"), "one");
	const gen1 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
	if (!gen1.saved) throw gen1.error;
	return { ...env, gen1 };
}

/** Moves the image's change time on without touching its bytes or the worktree's files. */
function touchImage(imagePath: string): void {
	const later = new Date(Date.now() + 5_000);
	utimesSync(imagePath, later, later);
}

/** What `report` says besides the stored head's summary and the error, which tests check on their own. */
function withoutHeadAndError(report: object): object {
	const { head: _head, error: _error, ...rest } = report as { head?: unknown; error?: unknown };
	return rest;
}

describe("the head report", () => {
	test("says snapshots are off, for the chain asked for", async () => {
		const env = await initialized();
		const report = await snapshotHead({
			cwd: env.mountA,
			chain: "named",
			snapshots: { ...env.snapshots, on: false },
			agentDir: env.sandbox.agentDir,
			env: {},
		});
		assert.deepEqual(withoutHeadAndError(report), {
			saved: false,
			snapshotId: null,
			chain: "named",
			omitted: [],
			changedPaths: [],
			changedCount: 0,
		});
		assert.ok(!report.saved && isSnapshotError(report.error));
		assert.equal(report.error.code, "snapshots-off");
		assert.equal(
			report.error.message,
			"Snapshots are turned off. Enable them with `atomic snapshots on --storage <url>`.",
		);
		assert.equal(report.error.retryable, false);
	});

	for (const [label, options] of [
		["asked for", { chain: "  spaced  " }],
		["set in the settings", { snapshots: { chain: "  spaced  " } }],
		["the caller's default", { defaultChain: "  spaced  " }],
	] as const) {
		test(`names the chain ${label} without its spaces when the settings don't resolve`, async () => {
			const sandbox = createSnapshotSandbox("atomic-head-");
			const report = await snapshotHeadInternal({
				cwd: sandbox.mount("a"),
				agentDir: sandbox.agentDir,
				env: {},
				...options,
				snapshots: { on: true, storage: "nope://somewhere", ...("snapshots" in options ? options.snapshots : {}) },
			});
			assert.deepEqual(withoutHeadAndError(report), {
				saved: false,
				snapshotId: null,
				chain: "spaced",
				omitted: [],
				changedPaths: [],
				changedCount: 0,
			});
			assert.ok(!report.saved && isSnapshotError(report.error));
		});
	}

	test("needs a storage location when snapshots are on", async () => {
		const sandbox = createSnapshotSandbox("atomic-head-");
		const report = await snapshotHead({
			cwd: sandbox.mount("a"),
			chain: CHAIN,
			snapshots: { on: true },
			agentDir: sandbox.agentDir,
			env: {},
		});
		assert.ok(!report.saved && isSnapshotError(report.error));
		assert.equal(report.error.code, "no-storage");
		assert.equal(
			report.error.message,
			"Snapshots are turned on by the SDK option snapshots.on, but no snapshot storage is set, so no snapshots are " +
				"being saved (no-storage). Set an az://, s3://, gs://, or file:// URL with the SDK option snapshots.storage. " +
				"Other ways to set it: `atomic snapshots on --storage <url>` (snapshots.storage in settings.json); " +
				"ATOMIC_SNAPSHOTS_STORAGE=<url>; or the RPC command set_snapshots. To turn " +
				"snapshots off instead: pass snapshots.on: false. See https://docs.bastani.ai/worktree-snapshots/cloud-storage",
		);
	});

	test("names the snapshot an unfinished restore was installing, and the worktree's base", async () => {
		const env = await savedChain();
		await writeRestoreMarker(env.stateDir, {
			version: 2,
			chain: CHAIN,
			snapshotId: env.gen1.snapshotId,
			generation: 1,
			phase: "staged",
			startedAt: new Date().toISOString(),
		});
		assert.deepEqual(await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common }), {
			saved: false,
			snapshotId: env.gen1.snapshotId,
			chain: CHAIN,
			baseId: env.prepared.base.baseId,
			omitted: [{ reason: "restore-incomplete" }],
			changedPaths: [],
			changedCount: 0,
		});
		const { storage: _storage, ...withoutStorage } = env.snapshots;
		const report = await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common, snapshots: withoutStorage });
		assert.ok(!report.saved && isSnapshotError(report.error));
		assert.equal(report.error.code, "no-storage");
	});

	test("before any save: saved while the worktree holds its base, then not saved, naming the image", async () => {
		const env = await initialized();
		assert.deepEqual(await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common }), {
			saved: true,
			snapshotId: null,
			chain: CHAIN,
			generation: 0,
			baseId: env.prepared.base.baseId,
		});
		writeImageBlock(env.imageA, BLOCK * 4, 0xaa);
		writeFileSync(join(env.mountA, "a.txt"), "one");
		assert.deepEqual(await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common }), {
			saved: false,
			snapshotId: null,
			chain: CHAIN,
			baseId: env.prepared.base.baseId,
			omitted: [],
			changedPaths: [env.imageA],
			changedCount: 1,
		});
	});

	test("decides by the worktree's files when its record has no image stamp", async () => {
		const env = await savedChain();
		const { imageStamp: _stamp, ...marker } = (await readChainMarker(env.stateDir))!;
		await writeChainMarker(env.stateDir, marker);
		const report = await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(report.saved, true);
		writeFileSync(join(env.mountA, "b.txt"), "two");
		assert.equal((await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common })).saved, false);
	});

	test("decides by the worktree's files when its image file moved", async () => {
		const env = await savedChain();
		renameSync(env.imageA, `${env.imageA}.moved`);
		assert.equal((await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common })).saved, true);
	});

	test("reports unverified (not changed) when a mounted save is later unmounted and its stamp moves, and keeps unsaved for mounted edits, release edits, or replaced/deleted images", async () => {
		// (a) Mounted save, then external unmount that moves the image stamp -> honest can't-tell (unverified, exit 1).
		const env = await savedChain();
		await env.mock.controller.unmount({ imagePath: env.imageA, mountPoint: env.mountA, format: "xfs-raw" });
		touchImage(env.imageA);
		const unmounted = await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.equal(unmounted.saved, false);
		assert.ok(!unmounted.saved);
		assert.deepEqual(unmounted.changedPaths, []);
		assert.equal(unmounted.changedCount, 0);
		assert.equal(unmounted.omitted.length, 1);
		assert.equal(unmounted.omitted[0]!.reason, "unverified");
		assert.equal(unmounted.omitted[0]!.message, WORKTREE_UNMOUNTED_SINCE_SAVE);
		assert.doesNotMatch(unmounted.omitted[0]!.message ?? "", /nothing changed/iu);

		// Backward compatibility: an earlier marker lacking savedWhileMounted (with worktreeListingDigest) behaves the same.
		const savedMarker = (await readChainMarker(env.stateDir))!;
		const { savedWhileMounted: _swm, ...legacyMarker } = savedMarker;
		await writeChainMarker(env.stateDir, legacyMarker);
		const legacyReport = await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.ok(!legacyReport.saved);
		assert.equal(legacyReport.omitted[0]?.reason, "unverified");
		assert.deepEqual(legacyReport.changedPaths, []);

		// Without a recorded imageStamp, Atomic cannot verify it is the same backing file, so it does not claim unmount.
		const { imageStamp: _missingStamp, ...stamplessMarker } = savedMarker;
		await writeChainMarker(env.stateDir, stamplessMarker);
		const stamplessReport = await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.ok(!stamplessReport.saved);
		assert.deepEqual(stamplessReport.omitted, []);
		assert.deepEqual(stamplessReport.changedPaths, [env.imageA]);
		assert.equal(stamplessReport.changedCount, 1);
		await writeChainMarker(env.stateDir, savedMarker);

		// Replacing the image with another inode or deleting it while unmounted still reports changed, not unmounted.
		const replacement = `${env.imageA}.other`;
		writeFileSync(replacement, Buffer.alloc(16 * 1024 * 1024));
		renameSync(replacement, env.imageA);
		const replaced = await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.ok(!replaced.saved);
		assert.deepEqual(replaced.omitted, []);
		assert.deepEqual(replaced.changedPaths, [env.imageA]);
		assert.equal(replaced.changedCount, 1);

		rmSync(env.imageA);
		const deleted = await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.ok(!deleted.saved);
		assert.deepEqual(deleted.omitted, []);
		assert.deepEqual(deleted.changedPaths, [env.imageA]);
		assert.equal(deleted.changedCount, 1);

		// (b) Mounted save, a file edit (unsaved while still mounted), then unmount -> stays unverified (never saved).
		const editedEnv = await savedChain();
		writeFileSync(join(editedEnv.mountA, "edited.txt"), "edited");
		touchImage(editedEnv.imageA);
		const whileMounted = await snapshotHead({ cwd: editedEnv.mountA, chain: CHAIN, ...editedEnv.common });
		assert.ok(!whileMounted.saved);
		assert.deepEqual(whileMounted.omitted, []);
		assert.deepEqual(whileMounted.changedPaths, [editedEnv.imageA]);
		assert.equal(whileMounted.changedCount, 1);

		await editedEnv.mock.controller.unmount({
			imagePath: editedEnv.imageA,
			mountPoint: editedEnv.mountA,
			format: "xfs-raw",
		});
		const afterUnmount = await snapshotHead({ cwd: editedEnv.mountA, chain: CHAIN, ...editedEnv.common });
		assert.ok(!afterUnmount.saved);
		assert.equal(afterUnmount.omitted[0]?.reason, "unverified");
		assert.deepEqual(afterUnmount.changedPaths, []);

		// (d) Release save: untouched detached image is saved: true; editing the detached image reports unsaved.
		const relEnv = await initialized();
		writeImageBlock(relEnv.imageA, BLOCK * 4, 0x33);
		const released = await saveSnapshot({
			cwd: relEnv.mountA,
			chain: CHAIN,
			reason: "release",
			...relEnv.common,
		});
		assert.equal(released.saved, true);
		const relClean = await snapshotHead({ cwd: relEnv.mountA, chain: CHAIN, ...relEnv.common });
		assert.equal(relClean.saved, true);
		touchImage(relEnv.imageA);
		const relDirty = await snapshotHead({ cwd: relEnv.mountA, chain: CHAIN, ...relEnv.common });
		assert.ok(!relDirty.saved);
		assert.deepEqual(relDirty.omitted, []);
		assert.deepEqual(relDirty.changedPaths, [relEnv.imageA]);
		assert.equal(relDirty.changedCount, 1);
	});

	test("with a controller that can't say what is mounted, decides by the worktree's files", async () => {
		const env = await savedChain({ withoutIsMounted: true });
		touchImage(env.imageA);
		assert.equal((await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common })).saved, true);
		writeFileSync(join(env.mountA, "b.txt"), "two");
		assert.equal((await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common })).saved, false);
	});

	test("stops at the stored head when it is cancelled", async () => {
		const env = await savedChain();
		const controller = new AbortController();
		const reason = new Error("head check cancelled");
		controller.abort(reason);
		const report = await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common, signal: controller.signal });
		assert.deepEqual(withoutHeadAndError(report), {
			saved: false,
			snapshotId: null,
			chain: CHAIN,
			omitted: [],
			changedPaths: [],
			changedCount: 0,
		});
	});

	for (const [field, value] of [
		["chain", "other-chain"],
		["generation", 7],
		["snapshotId", "snap-other"],
		["manifestSha256", "e".repeat(64)],
	] as const) {
		test(`doesn't count a worktree whose record names another ${field} than the head as saved`, async () => {
			const env = await savedChain();
			const marker = (await readChainMarker(env.stateDir))!;
			await writeChainMarker(env.stateDir, { ...marker, [field]: value });
			const report = await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common });
			assert.equal(report.saved, false);
			assert.equal(report.snapshotId, env.gen1.snapshotId);
		});

		test(`leaves a save-in-progress record that names another ${field} than the head, and the worktree's record`, async () => {
			const env = await savedChain();
			const marker = (await readChainMarker(env.stateDir))!;
			writeImageBlock(env.imageA, BLOCK * 6, 0xbb);
			const gen2 = await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common });
			if (!gen2.saved) throw gen2.error;
			const committed = (await readChainMarker(env.stateDir))!;
			await writeChainMarker(env.stateDir, marker);
			writeFileSync(pendingSaveMarkerPath(env.stateDir), JSON.stringify({ ...committed, [field]: value }));
			const report = await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common });
			assert.equal(report.saved, false);
			assert.deepEqual(await readChainMarker(env.stateDir), marker);
			assert.equal(existsSync(pendingSaveMarkerPath(env.stateDir)), true);
		});
	}

	test("reports a head whose manifest can't be read as not saved, with the error", async () => {
		const env = await savedChain();
		rmSync(join(env.sandbox.storeDir, "manifests", `${env.gen1.snapshotId}.json`));
		const clean = await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.deepEqual(withoutHeadAndError(clean), {
			saved: false,
			snapshotId: env.gen1.snapshotId,
			chain: CHAIN,
			baseId: env.prepared.base.baseId,
			omitted: [],
			changedPaths: [],
			changedCount: 0,
		});
		assert.ok(!clean.saved && isSnapshotError(clean.error));
		writeFileSync(join(env.mountA, "b.txt"), "two");
		touchImage(env.imageA);
		const changed = await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common });
		assert.ok(!changed.saved);
		assert.deepEqual(changed.changedPaths, [env.imageA]);
		assert.ok(isSnapshotError(changed.error));
	});

	test("for a folder Atomic never set up, names the stored head and the base it was made from", async () => {
		const env = await savedChain();
		const report = await snapshotHead({ cwd: env.sandbox.mount("fresh"), chain: CHAIN, ...env.common });
		assert.deepEqual(withoutHeadAndError(report), {
			saved: false,
			snapshotId: env.gen1.snapshotId,
			chain: CHAIN,
			baseId: env.prepared.base.baseId,
			omitted: [
				{
					reason: "unverified",
					message:
						"Atomic has no record of this folder's files on this chain, because `atomic snapshots init`, `restore` or a save didn't set it up here for it, so it can't tell whether they're saved.",
				},
			],
			changedPaths: [],
			changedCount: 0,
		});
		assert.equal(report.head?.generation, 1);
	});

	test("with a mount helper, never calls a worktree whose record matches the head saved", async () => {
		const env = await savedChain();
		const { mountController: _controller, ...helperSettings } = env.snapshots;
		const viaHelper = {
			...env.common,
			snapshots: { ...helperSettings, mountHelper: join(env.sandbox.root, "helper.sock") },
		};
		const unverified = {
			reason: "unverified",
			message:
				"Atomic keeps no record of the files in a mount helper's slot, so it can't tell whether this worktree changed since it was last saved or restored.",
		};
		const report = await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...viaHelper });
		assert.deepEqual(withoutHeadAndError(report), {
			saved: false,
			snapshotId: env.gen1.snapshotId,
			chain: CHAIN,
			baseId: env.prepared.base.baseId,
			omitted: [unverified],
			changedPaths: [],
			changedCount: 0,
		});
		assert.equal("error" in report, false);
		rmSync(join(env.sandbox.storeDir, "manifests", `${env.gen1.snapshotId}.json`));
		const unreadable = await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...viaHelper });
		assert.ok(!unreadable.saved && isSnapshotError(unreadable.error));
	});

	test("with a mount helper set and a controller given, checks the worktree as the controller's", async () => {
		const env = await savedChain();
		const report = await snapshotHead({
			cwd: env.mountA,
			chain: CHAIN,
			...env.common,
			snapshots: { ...env.snapshots, mountHelper: join(env.sandbox.root, "helper.sock") },
		});
		assert.equal(report.saved, true);
	});

	test.skipIf(process.platform !== "linux")("leaves no folder of the store open", async () => {
		const env = await savedChain();
		const storeDir = realpathSync(env.sandbox.storeDir);
		const openInStore = () =>
			readdirSync("/proc/self/fd").filter((fd) => {
				try {
					return readlinkSync(join("/proc/self/fd", fd)) === storeDir;
				} catch {
					return false;
				}
			}).length;
		const before = openInStore();
		await snapshotHead({ cwd: env.mountA, chain: CHAIN, ...env.common });
		await snapshotHead({ cwd: env.sandbox.mount("fresh"), chain: CHAIN, ...env.common });
		assert.equal(openInStore(), before);
	});
});
