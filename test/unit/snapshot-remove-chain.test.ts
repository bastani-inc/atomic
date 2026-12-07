import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import { confirmOnTerminal, runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import {
	collectSnapshotStoreGarbage,
	LocalSnapshotObjectStore,
	openSnapshotObjectStore,
} from "../../packages/coding-agent/src/core/snapshot-storage/index.js";
import {
	chainMarkerPath,
	forkSnapshot,
	initSnapshotWorktree,
	isSnapshotError,
	listSnapshots,
	removeSnapshotChain,
	resolveWorktreeStateDir,
	restoreSnapshot,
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
	vi.restoreAllMocks();
	removeSnapshotSandboxes();
});

const SOURCE = "source-chain";

/** A chain of two generations, saved from worktree `a`, and a fork of it in the same storage. */
async function twoChains() {
	const sandbox = createSnapshotSandbox("atomic-remove-");
	const mock = createMockMount();
	const snapshots = snapshotSettings(sandbox, mock.controller);
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const initA = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: SOURCE, ...common });
	writeImageBlock(initA.imagePath, BLOCK * 4, 0xa1);
	const gen1 = await saveSnapshot({ cwd: mountA, chain: SOURCE, ...common });
	if (!gen1.saved) throw gen1.error;
	writeImageBlock(initA.imagePath, BLOCK * 5, 0xa2);
	const gen2 = await saveSnapshot({ cwd: mountA, chain: SOURCE, ...common });
	if (!gen2.saved) throw gen2.error;
	await forkSnapshot({ fromChain: SOURCE, chain: "kept", generation: 1, ...common });
	return { sandbox, common, mountA, imageA: initA.imagePath, outside: sandbox.root };
}

/** Rewrites worktree `a`'s marker as one written before markers recorded their storage. */
async function withoutStorageUrl(env: Awaited<ReturnType<typeof twoChains>>) {
	const { stateDir } = await resolveWorktreeStateDir(env.sandbox.imageDir, env.mountA);
	const path = chainMarkerPath(stateDir);
	const { storageUrl, ...legacy } = JSON.parse(readFileSync(path, "utf8")) as { storageUrl?: string };
	assert.equal(typeof storageUrl, "string");
	const text = `${JSON.stringify(legacy, null, "\t")}\n`;
	writeFileSync(path, text);
	return { path, text };
}

describe("removing a chain", () => {
	test("a dry run reports the head, the generations and the bytes cleanup would reclaim, and removes nothing", async () => {
		const env = await twoChains();
		const report = await removeSnapshotChain({ chain: SOURCE, cwd: env.outside, dryRun: true, ...env.common });
		assert.equal(report.removed, false);
		assert.equal(report.dryRun, true);
		assert.equal(report.head?.generation, 2);
		assert.equal(report.manifestKeys.length, 2);
		assert.deepEqual(
			report.generations.map((g) => g.generation),
			[1, 2],
		);
		// Generation 2's block 5 is named by no other chain; generation 1's objects are shared with the fork.
		assert.ok(report.reclaimableBytes > 0, `reclaimable ${report.reclaimableBytes}`);
		// Generation 1's layer stays: the fork's generation 1 names it.
		assert.deepEqual(
			report.keptLayers.map((layer) => layer.keptBy),
			[[{ chain: "kept", generation: 1, snapshotId: report.keptLayers[0]?.keptBy[0]?.snapshotId }]],
		);
		assert.ok((report.keptLayers[0]?.storedBytes ?? 0) > 0);
		assert.match(report.cleanupCommand, /^atomic snapshots cleanup --storage file:\/\//u);
		const listed = await listSnapshots({ cwd: env.outside, chain: SOURCE, ...env.common });
		assert.equal(listed.head?.generation, 2);
	});

	test("removes only the head; after cleanup the other chain still restores, and the removed one is gone", async () => {
		const env = await twoChains();
		const report = await removeSnapshotChain({ chain: SOURCE, cwd: env.outside, ...env.common });
		assert.equal(report.removed, true);
		assert.deepEqual((await listSnapshots({ cwd: env.outside, chain: SOURCE, ...env.common })).generations, []);

		const store = await openSnapshotObjectStore({ url: env.common.snapshots.storage as string });
		try {
			const collected = await collectSnapshotStoreGarbage(store, { graceSeconds: 0, noActiveWriters: true });
			assert.ok(collected.deleted.length > 0);
		} finally {
			await store.close();
		}
		const woke = await restoreSnapshot({ cwd: env.sandbox.mount("k"), chain: "kept", ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xa1));
		await assert.rejects(
			removeSnapshotChain({ chain: SOURCE, cwd: env.outside, ...env.common }),
			(error) => isSnapshotError(error) && error.code === "no-chain",
		);
	});

	test("refuses the chain this worktree saves to unless forced, and then its next save starts the chain afresh", async () => {
		const env = await twoChains();
		await assert.rejects(
			removeSnapshotChain({ chain: SOURCE, cwd: env.mountA, ...env.common }),
			(error) => isSnapshotError(error) && error.code === "busy" && /again with --force/u.test(error.message),
		);
		assert.equal((await listSnapshots({ cwd: env.outside, chain: SOURCE, ...env.common })).head?.generation, 2);

		const report = await removeSnapshotChain({ chain: SOURCE, cwd: env.mountA, force: true, ...env.common });
		assert.equal(report.worktreeChain, "yes");
		writeImageBlock(env.imageA, BLOCK * 6, 0xa3);
		const next = await saveSnapshot({ cwd: env.mountA, chain: SOURCE, ...env.common });
		if (!next.saved) throw next.error;
		assert.equal(next.generation, 1);
		const listed = await listSnapshots({ cwd: env.outside, chain: SOURCE, ...env.common });
		assert.deepEqual(
			listed.generations.map((g) => g.generation),
			[1],
		);
	});

	test("a removal stopped after the head is gone deletes the manifests it left when run again", async () => {
		const env = await twoChains();
		const before = await removeSnapshotChain({ chain: SOURCE, cwd: env.outside, dryRun: true, ...env.common });
		// An earlier removal deleted the head and stopped before its manifests.
		rmSync(join(env.sandbox.storeDir, "heads", `${SOURCE}.json`));
		// Manifests without a head may be a first save in progress, so cleaning them up needs no active writers.
		await assert.rejects(
			removeSnapshotChain({ chain: SOURCE, cwd: env.outside, ...env.common }),
			(error) =>
				isSnapshotError(error) && error.code === "request-rejected" && /--no-active-writers/u.test(error.message),
		);
		for (const key of before.manifestKeys)
			assert.equal(existsSync(join(env.sandbox.storeDir, ...key.split("/"))), true);
		const resumed = await removeSnapshotChain({
			chain: SOURCE,
			cwd: env.outside,
			noActiveWriters: true,
			...env.common,
		});
		assert.equal(resumed.removed, true);
		assert.equal(resumed.head, undefined);
		assert.deepEqual(resumed.manifestKeys, before.manifestKeys);
		for (const key of before.manifestKeys)
			assert.equal(existsSync(join(env.sandbox.storeDir, ...key.split("/"))), false);
		await assert.rejects(
			removeSnapshotChain({ chain: SOURCE, cwd: env.outside, noActiveWriters: true, ...env.common }),
			(error) => isSnapshotError(error) && error.code === "no-chain",
		);
	});

	test("a chain of the same name in other storage isn't this worktree's chain, and removing it leaves the worktree alone", async () => {
		const env = await twoChains();
		const other = {
			...env.common.snapshots,
			storage: pathToFileURL(join(env.sandbox.root, "other-store")).toString(),
		};
		await forkSnapshot({
			fromChain: SOURCE,
			chain: SOURCE,
			fromSnapshots: env.common.snapshots,
			snapshots: other,
			agentDir: env.sandbox.agentDir,
			env: {},
		});
		const removed = await removeSnapshotChain({
			chain: SOURCE,
			cwd: env.mountA,
			snapshots: other,
			agentDir: env.sandbox.agentDir,
			env: {},
		});
		assert.equal(removed.worktreeChain, "no");
		assert.equal(removed.removed, true);
		writeImageBlock(env.imageA, BLOCK * 9, 0xa9);
		const next = await saveSnapshot({ cwd: env.mountA, chain: SOURCE, ...env.common });
		if (!next.saved) throw next.error;
		assert.equal(next.generation, 3);
	});

	test("the same storage folder through a link is this worktree's storage: removing needs --force, then the next save starts afresh", async () => {
		const env = await twoChains();
		const link = join(env.sandbox.root, "store-link");
		symlinkSync(env.sandbox.storeDir, link, "junction");
		const viaLink = {
			...env.common,
			snapshots: { ...env.common.snapshots, storage: pathToFileURL(link).toString() },
		};
		await assert.rejects(
			removeSnapshotChain({ chain: SOURCE, cwd: env.mountA, ...viaLink }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "busy" &&
				/is the chain this worktree saves to/u.test(error.message),
		);
		assert.equal((await listSnapshots({ cwd: env.outside, chain: SOURCE, ...env.common })).head?.generation, 2);
		const removed = await removeSnapshotChain({ chain: SOURCE, cwd: env.mountA, force: true, ...viaLink });
		assert.equal(removed.worktreeChain, "yes");
		writeImageBlock(env.imageA, BLOCK * 6, 0xa3);
		const next = await saveSnapshot({ cwd: env.mountA, chain: SOURCE, ...env.common });
		if (!next.saved) throw next.error;
		assert.equal(next.generation, 1);
	});

	test("a link moved elsewhere after the removal read the head still names the folder it deletes in", async () => {
		const env = await twoChains();
		const link = join(env.sandbox.root, "store-link");
		symlinkSync(env.sandbox.storeDir, link, "junction");
		const elsewhere = join(env.sandbox.root, "elsewhere");
		mkdirSync(elsewhere);
		const original = LocalSnapshotObjectStore.prototype.getHead;
		vi.spyOn(LocalSnapshotObjectStore.prototype, "getHead").mockImplementation(async function (
			this: LocalSnapshotObjectStore,
			chain,
			options,
		) {
			const head = await original.call(this, chain, options);
			// The store has bound the worktree's storage folder; the link now points at another one.
			rmSync(link);
			symlinkSync(elsewhere, link, "junction");
			return head;
		});
		const viaLink = {
			...env.common,
			snapshots: { ...env.common.snapshots, storage: pathToFileURL(link).toString() },
		};
		await assert.rejects(
			removeSnapshotChain({ chain: SOURCE, cwd: env.mountA, ...viaLink }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "busy" &&
				/is the chain this worktree saves to/u.test(error.message),
		);
		vi.restoreAllMocks();
		assert.equal((await listSnapshots({ cwd: env.outside, chain: SOURCE, ...env.common })).head?.generation, 2);
	});

	test("a marker whose storage URL can't be read is unknown even when this chain lists its generation, and is left as it is", async () => {
		const env = await twoChains();
		const { stateDir } = await resolveWorktreeStateDir(env.sandbox.imageDir, env.mountA);
		const path = chainMarkerPath(stateDir);
		const text = `${JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), storageUrl: "ftp://example.com/snapshots" }, null, "\t")}\n`;
		writeFileSync(path, text);
		await assert.rejects(
			removeSnapshotChain({ chain: SOURCE, cwd: env.mountA, ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "busy" &&
				/can't tell whether in this storage/u.test(error.message),
		);
		const removed = await removeSnapshotChain({ chain: SOURCE, cwd: env.mountA, force: true, ...env.common });
		assert.equal(removed.worktreeChain, "unknown");
		assert.equal(readFileSync(path, "utf8"), text);
	});

	test("a marker that doesn't record its storage is this storage's when this chain lists its generation; forced, the next save starts afresh", async () => {
		const env = await twoChains();
		await withoutStorageUrl(env);
		await assert.rejects(
			removeSnapshotChain({ chain: SOURCE, cwd: env.mountA, ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "busy" &&
				/is the chain this worktree saves to/u.test(error.message),
		);
		const removed = await removeSnapshotChain({ chain: SOURCE, cwd: env.mountA, force: true, ...env.common });
		assert.equal(removed.worktreeChain, "yes");
		writeImageBlock(env.imageA, BLOCK * 6, 0xa3);
		const next = await saveSnapshot({ cwd: env.mountA, chain: SOURCE, ...env.common });
		if (!next.saved) throw next.error;
		assert.equal(next.generation, 1);
	});

	test("a marker that doesn't record its storage, for a generation this chain doesn't list, needs --force and is left as it is", async () => {
		const env = await twoChains();
		const other = {
			...env.common.snapshots,
			storage: pathToFileURL(join(env.sandbox.root, "other-store")).toString(),
		};
		await forkSnapshot({
			fromChain: SOURCE,
			chain: SOURCE,
			fromSnapshots: env.common.snapshots,
			snapshots: other,
			agentDir: env.sandbox.agentDir,
			env: {},
		});
		const legacy = await withoutStorageUrl(env);
		const inOther = { cwd: env.mountA, snapshots: other, agentDir: env.sandbox.agentDir, env: {} };
		await assert.rejects(
			removeSnapshotChain({ chain: SOURCE, ...inOther }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "busy" &&
				/can't tell whether in this storage.*atomic snapshots save --new-chain/u.test(error.message),
		);
		const shown: string[] = [];
		const dryRun = await runSnapshotsCommand(
			["remove", "--chain", SOURCE, "--dry-run", "--worktree", env.mountA, "--storage", other.storage],
			{
				cwd: env.outside,
				agentDir: env.sandbox.agentDir,
				env: { ATOMIC_SNAPSHOTS_IMAGE_DIR: env.sandbox.imageDir },
				stdout: (line) => shown.push(line),
				stderr: (line) => shown.push(line),
			},
		);
		assert.equal(dryRun, 0);
		assert.match(shown.join("\n"), /can't tell whether it saves to it in this storage: removing it needs --force/u);
		assert.match(
			shown.join("\n"),
			/To remove it, run: atomic snapshots remove --chain source-chain --worktree .* --force --yes$/u,
		);
		const removed = await removeSnapshotChain({ chain: SOURCE, force: true, ...inOther });
		assert.equal(removed.worktreeChain, "unknown");
		assert.equal(removed.removed, true);
		assert.equal(readFileSync(legacy.path, "utf8"), legacy.text);
		// The worktree saved to the first storage, where its chain carries on.
		writeImageBlock(env.imageA, BLOCK * 9, 0xa9);
		const next = await saveSnapshot({ cwd: env.mountA, chain: SOURCE, ...env.common });
		if (!next.saved) throw next.error;
		assert.equal(next.generation, 3);
	});

	test("after a forced removal that left the marker as it is, the next save stops with head-missing and a new-chain save starts afresh", async () => {
		const env = await twoChains();
		const legacy = await withoutStorageUrl(env);
		// A generation this chain doesn't list, so Atomic can't tell where the worktree saved it.
		writeFileSync(
			legacy.path,
			JSON.stringify({ ...JSON.parse(legacy.text), snapshotId: `snap-${"0".repeat(32)}` }, null, "\t"),
		);
		const removed = await removeSnapshotChain({ chain: SOURCE, cwd: env.mountA, force: true, ...env.common });
		assert.equal(removed.worktreeChain, "unknown");
		writeImageBlock(env.imageA, BLOCK * 6, 0xa3);
		const stopped = await saveSnapshot({ cwd: env.mountA, chain: SOURCE, ...env.common });
		assert.equal(stopped.saved, false);
		assert.equal(!stopped.saved && stopped.error.code === "chain-conflict" && stopped.error.conflict, "head-missing");
		const fresh = await saveSnapshot({ cwd: env.mountA, chain: SOURCE, newChain: true, ...env.common });
		if (!fresh.saved) throw fresh.error;
		assert.equal(fresh.generation, 1);
	});

	test("a forced removal whose manifests fail to delete still lets the worktree's next save start the chain afresh", async () => {
		const env = await twoChains();
		const original = LocalSnapshotObjectStore.prototype.deleteMany;
		let failed = false;
		vi.spyOn(LocalSnapshotObjectStore.prototype, "deleteMany").mockImplementation(async function (
			this: LocalSnapshotObjectStore,
			targets,
			options,
		) {
			const manifests = targets.filter((t) => typeof t === "string" && t.startsWith("manifests/")) as string[];
			if (!failed && manifests.length > 0) {
				failed = true;
				return {
					deleted: [],
					skippedPrecondition: [],
					failed: manifests.map((key) => ({ key, code: "io", message: "injected" })),
				};
			}
			return original.call(this, targets, options);
		});
		await assert.rejects(
			removeSnapshotChain({ chain: SOURCE, cwd: env.mountA, force: true, ...env.common }),
			(error) => isSnapshotError(error) && error.code === "io" && /Run the same command again/u.test(error.message),
		);
		const finished = await removeSnapshotChain({
			chain: SOURCE,
			cwd: env.mountA,
			force: true,
			noActiveWriters: true,
			...env.common,
		});
		assert.equal(finished.removed, true);
		vi.restoreAllMocks();
		writeImageBlock(env.imageA, BLOCK * 8, 0xa8);
		const next = await saveSnapshot({ cwd: env.mountA, chain: SOURCE, ...env.common });
		if (!next.saved) throw next.error;
		assert.equal(next.generation, 1);
	});

	test("a marker that can't be read after the head is gone stops the removal, and running it again finishes it", async () => {
		const env = await twoChains();
		const { stateDir } = await resolveWorktreeStateDir(env.sandbox.imageDir, env.mountA);
		const marker = chainMarkerPath(stateDir);
		const original = LocalSnapshotObjectStore.prototype.deleteMany;
		vi.spyOn(LocalSnapshotObjectStore.prototype, "deleteMany").mockImplementation(async function (
			this: LocalSnapshotObjectStore,
			targets,
			options,
		) {
			const result = await original.call(this, targets, options);
			// Once the head is deleted, the worktree's marker can't be read for a moment.
			if (targets.some((t) => typeof t !== "string" && t.key === `heads/${SOURCE}.json`)) chmodSync(marker, 0o000);
			return result;
		});
		await assert.rejects(removeSnapshotChain({ chain: SOURCE, cwd: env.mountA, force: true, ...env.common }));
		vi.restoreAllMocks();
		chmodSync(marker, 0o600);
		const left = await removeSnapshotChain({ chain: SOURCE, cwd: env.mountA, dryRun: true, ...env.common });
		assert.equal(left.head, undefined);
		assert.equal(left.manifestKeys.length, 2);
		const finished = await removeSnapshotChain({
			chain: SOURCE,
			cwd: env.mountA,
			force: true,
			noActiveWriters: true,
			...env.common,
		});
		assert.equal(finished.removed, true);
		writeImageBlock(env.imageA, BLOCK * 10, 0xaa);
		const next = await saveSnapshot({ cwd: env.mountA, chain: SOURCE, ...env.common });
		if (!next.saved) throw next.error;
		assert.equal(next.generation, 1);
	});

	test("a stop before the removal deletes anything rejects with its reason and leaves the chain as it was", async () => {
		const env = await twoChains();
		const before = await removeSnapshotChain({ chain: SOURCE, cwd: env.outside, dryRun: true, ...env.common });
		const controller = new AbortController();
		const reason = new Error("stopped");
		const original = LocalSnapshotObjectStore.prototype.list;
		// The stop comes while the removal lists the chain's manifests, after it read the head.
		vi.spyOn(LocalSnapshotObjectStore.prototype, "list").mockImplementation(function (
			this: LocalSnapshotObjectStore,
			prefix,
			options,
		) {
			if (prefix === "manifests/") controller.abort(reason);
			return original.call(this, prefix, options);
		});
		await assert.rejects(
			removeSnapshotChain({ chain: SOURCE, cwd: env.outside, signal: controller.signal, ...env.common }),
			(error) => error === reason,
		);
		vi.restoreAllMocks();
		assert.equal((await listSnapshots({ cwd: env.outside, chain: SOURCE, ...env.common })).head?.generation, 2);
		for (const key of before.manifestKeys)
			assert.equal(existsSync(join(env.sandbox.storeDir, ...key.split("/"))), true);
	});

	test("a head that appears after a no-head preview makes the removal refuse", async () => {
		const env = await twoChains();
		const headPath = join(env.sandbox.storeDir, "heads", `${SOURCE}.json`);
		const head = readFileSync(headPath);
		rmSync(headPath);
		const preview = await removeSnapshotChain({ chain: SOURCE, cwd: env.outside, dryRun: true, ...env.common });
		assert.equal(preview.head, undefined);
		writeFileSync(headPath, head);
		await assert.rejects(
			removeSnapshotChain({
				chain: SOURCE,
				cwd: env.outside,
				noActiveWriters: true,
				expectHead: null,
				...env.common,
			}),
			(error) =>
				isSnapshotError(error) &&
				error.code === "chain-conflict" &&
				/wasn't there when it was shown/u.test(error.message),
		);
		assert.equal((await listSnapshots({ cwd: env.outside, chain: SOURCE, ...env.common })).head?.generation, 2);
	});

	test("a save that lands after the head was read makes the removal fail and keeps the chain", async () => {
		const env = await twoChains();
		const original = LocalSnapshotObjectStore.prototype.deleteMany;
		vi.spyOn(LocalSnapshotObjectStore.prototype, "deleteMany").mockImplementation(async function (
			this: LocalSnapshotObjectStore,
			targets,
			options,
		) {
			const head = targets.find((t) => typeof t !== "string" && t.key === `heads/${SOURCE}.json`);
			if (head) {
				// Another machine's save moves the head between the read and the delete.
				const path = join(env.sandbox.storeDir, "heads", `${SOURCE}.json`);
				const moved = JSON.parse(readFileSync(path, "utf8"));
				writeFileSync(path, JSON.stringify({ ...moved, updatedAt: new Date(Date.now() + 1000).toISOString() }));
			}
			return original.call(this, targets, options);
		});
		await assert.rejects(
			removeSnapshotChain({ chain: SOURCE, cwd: env.outside, ...env.common }),
			(error) =>
				isSnapshotError(error) && error.code === "chain-conflict" && /nothing was removed/u.test(error.message),
		);
		vi.restoreAllMocks();
		assert.equal((await listSnapshots({ cwd: env.outside, chain: SOURCE, ...env.common })).head?.generation, 2);
	});
});

describe("atomic snapshots remove", () => {
	const cli = async (
		env: Awaited<ReturnType<typeof twoChains>>,
		args: string[],
		confirm?: (q: string) => Promise<boolean>,
		signals: EventEmitter = new EventEmitter(),
	) => {
		const stdout: string[] = [];
		const stderr: string[] = [];
		const code = await runSnapshotsCommand(["remove", ...args, "--storage", env.common.snapshots.storage as string], {
			cwd: env.outside,
			agentDir: env.sandbox.agentDir,
			env: {},
			stdout: (line) => stdout.push(line),
			stderr: (line) => stderr.push(line),
			signals,
			...(confirm ? { confirm } : {}),
		});
		return { code, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
	};

	const headOf = async (env: Awaited<ReturnType<typeof twoChains>>) =>
		(await listSnapshots({ cwd: env.outside, chain: SOURCE, ...env.common })).head?.generation;

	test("a stop at the question removes nothing and exits with the stop's code, even when the answer was yes", async () => {
		const env = await twoChains();
		const signals = new EventEmitter();
		const yesAfterStop = await cli(
			env,
			["--chain", SOURCE],
			async () => {
				signals.emit("SIGTERM", "SIGTERM");
				return true;
			},
			signals,
		);
		assert.equal(yesAfterStop.code, 143);
		assert.doesNotMatch(yesAfterStop.stdout, /Removed chain/u);
		assert.match(yesAfterStop.stderr, /Stopped by SIGTERM before removing anything; nothing was removed\./u);
		assert.equal(await headOf(env), 2);

		// A question still waiting when the stop comes is left unanswered.
		const waiting = await cli(
			env,
			["--chain", SOURCE],
			() => {
				signals.emit("SIGINT", "SIGINT");
				return new Promise<boolean>(() => {});
			},
			signals,
		);
		assert.equal(waiting.code, 130);
		assert.doesNotMatch(waiting.stdout, /Removed chain/u);
		assert.match(waiting.stderr, /Stopped by SIGINT before removing anything; nothing was removed\./u);
		assert.equal(await headOf(env), 2);
	});

	test("a stop that comes once the removal is deleting lets it finish, and the command reports the removal", async () => {
		const signals = new EventEmitter();
		const original = LocalSnapshotObjectStore.prototype.deleteMany;
		vi.spyOn(LocalSnapshotObjectStore.prototype, "deleteMany").mockImplementation(async function (
			this: LocalSnapshotObjectStore,
			targets,
			options,
		) {
			const result = await original.call(this, targets, options);
			if (targets.some((t) => typeof t !== "string" && t.key === `heads/${SOURCE}.json`)) {
				signals.emit("SIGTERM", "SIGTERM");
			}
			return result;
		});
		for (const confirm of [undefined, async () => true]) {
			const env = await twoChains();
			const removed = await cli(env, ["--chain", SOURCE, ...(confirm ? [] : ["--yes"])], confirm, signals);
			assert.equal(removed.code, 0, removed.stderr);
			assert.match(removed.stdout, /^Removed chain source-chain/mu);
			assert.equal(await headOf(env), undefined);
		}
		vi.restoreAllMocks();
	});

	test("needs --chain, and --yes where there is no terminal to confirm on", async () => {
		const env = await twoChains();
		const noChain = await cli(env, []);
		assert.equal(noChain.code, 2);
		assert.match(noChain.stderr, /needs --chain <chain-id>/u);
		const noYes = await cli(env, ["--chain", SOURCE]);
		assert.equal(noYes.code, 2);
		assert.match(noYes.stderr, /--dry-run[^\n]*--yes/u);
	});

	test("a dry run shows what it removes and ends with the command that removes it", async () => {
		const env = await twoChains();
		const dry = await cli(env, ["--chain", SOURCE, "--dry-run"]);
		assert.equal(dry.code, 0);
		assert.match(dry.stdout, /head generation 2/u);
		assert.match(
			dry.stdout,
			// The suggested command keeps the storage this run named.
			/Nothing was removed\. To remove it, run: atomic snapshots remove --chain source-chain --storage '?file:\/\/[^ ]+ --yes$/u,
		);
		const json = await cli(env, ["--chain", SOURCE, "--dry-run", "--json"]);
		assert.equal(json.code, 0);
		const parsed = JSON.parse(json.stdout) as { dryRun: boolean; removed: boolean; chain: string };
		assert.deepEqual([parsed.dryRun, parsed.removed, parsed.chain], [true, false, SOURCE]);
	});

	test("removes only what it showed: a save during the question makes it refuse", async () => {
		const env = await twoChains();
		const moved = await cli(env, ["--chain", SOURCE], async () => {
			writeImageBlock(env.imageA, BLOCK * 7, 0xa7);
			const saved = await saveSnapshot({ cwd: env.mountA, chain: SOURCE, ...env.common });
			if (!saved.saved) throw saved.error;
			return true;
		});
		assert.equal(moved.code, 1);
		assert.match(moved.stderr, /is at generation 3, not the generation 2 shown before; nothing was removed/u);
		assert.equal((await listSnapshots({ cwd: env.outside, chain: SOURCE, ...env.common })).head?.generation, 3);
	});

	test("typing n at the question removes nothing and exits 1; only y or yes removes", async () => {
		const answer = async (typed: string | undefined) => {
			const input = new PassThrough();
			const output = new PassThrough();
			output.resume();
			const asked = confirmOnTerminal("Remove chain source-chain?", { input, output });
			if (typed === undefined) input.end();
			else input.write(`${typed}\n`);
			return await asked;
		};
		for (const typed of ["n", "N", "no", "", "maybe", undefined])
			assert.equal(await answer(typed), false, String(typed));
		for (const typed of ["y", "Y", "yes", " YES "]) assert.equal(await answer(typed), true, typed);

		const env = await twoChains();
		const input = new PassThrough();
		const output = new PassThrough();
		output.resume();
		const declined = await cli(env, ["--chain", SOURCE], (question) => {
			const asked = confirmOnTerminal(question, { input, output });
			input.write("n\n");
			return asked;
		});
		assert.equal(declined.code, 1);
		assert.match(declined.stdout, /Nothing was removed\.$/u);
		assert.equal((await listSnapshots({ cwd: env.outside, chain: SOURCE, ...env.common })).head?.generation, 2);
	});

	test("Ctrl+C at the terminal question closes it as a no and calls back to stop as SIGINT does", async () => {
		const input = new PassThrough();
		const output = Object.assign(new PassThrough(), { isTTY: true, columns: 80 });
		output.resume();
		let interrupted = 0;
		const asked = confirmOnTerminal("Remove chain source-chain?", { input, output }, undefined, () => {
			interrupted += 1;
		});
		input.write("\x03");
		assert.equal(await asked, false);
		assert.equal(interrupted, 1);
	});

	test("a stop closes the terminal question as a no, and it stops reading the input", async () => {
		const input = new PassThrough();
		const output = new PassThrough();
		output.resume();
		const stop = new AbortController();
		const asked = confirmOnTerminal("Remove chain source-chain?", { input, output }, stop.signal);
		assert.ok(input.listenerCount("data") > 0);
		stop.abort(new Error("stopped"));
		assert.equal(await asked, false);
		assert.equal(input.listenerCount("data"), 0);
		assert.equal(await confirmOnTerminal("Remove chain source-chain?", { input, output }, stop.signal), false);
	});

	test("asks before removing; no keeps the chain, yes removes it and names the cleanup command", async () => {
		const env = await twoChains();
		const declined = await cli(env, ["--chain", SOURCE], async () => false);
		assert.equal(declined.code, 1);
		assert.match(declined.stdout, /Nothing was removed\./u);
		const removed = await cli(env, ["--chain", SOURCE], async () => true);
		assert.equal(removed.code, 0);
		assert.match(removed.stdout, /Removed chain source-chain/u);
		assert.match(
			removed.stdout,
			/1 of its layer\(s\) \(.+\) stay, because generations of other chains stack on them\./u,
		);
		assert.match(removed.stdout, /To delete its stored objects, run: atomic snapshots cleanup --storage file:\/\//u);
		const again = await cli(env, ["--chain", SOURCE, "--yes", "--json"]);
		assert.equal(again.code, 1);
		assert.equal((JSON.parse(again.stdout) as { error: { code: string } }).error.code, "no-chain");
	});

	test("reports a shared layer even when the removed chain already dropped an older generation naming it, omits unrelated chains, and prints the layer count", async () => {
		const sandbox = createSnapshotSandbox("atomic-remove-superseded-");
		const mock = createMockMount();
		const snapshots = { ...snapshotSettings(sandbox, mock.controller), keepGenerations: 1 };
		const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
		const prepared = await prepareTestBase(sandbox, mock.controller);
		const mountA = sandbox.mount("a");
		const initA = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: SOURCE, ...common });
		writeImageBlock(initA.imagePath, BLOCK * 4, 0xb1);
		const gen1 = await saveSnapshot({ cwd: mountA, chain: SOURCE, ...common });
		if (!gen1.saved) throw gen1.error;
		await forkSnapshot({ fromChain: SOURCE, chain: "kept", generation: 1, ...common });
		writeImageBlock(initA.imagePath, BLOCK * 5, 0xb2);
		const gen2 = await saveSnapshot({ cwd: mountA, chain: SOURCE, ...common });
		if (!gen2.saved) throw gen2.error;

		const mountU = sandbox.mount("u");
		const initU = await initSnapshotWorktree({
			cwd: mountU,
			baseId: prepared.base.baseId,
			chain: "unrelated",
			...common,
		});
		writeImageBlock(initU.imagePath, BLOCK * 6, 0xc1);
		const u1 = await saveSnapshot({ cwd: mountU, chain: "unrelated", ...common });
		if (!u1.saved) throw u1.error;
		await forkSnapshot({ fromChain: "unrelated", chain: "unrelated-kept", generation: 1, ...common });
		writeImageBlock(initU.imagePath, BLOCK * 7, 0xc2);
		const u2 = await saveSnapshot({ cwd: mountU, chain: "unrelated", ...common });
		if (!u2.saved) throw u2.error;

		const report = await removeSnapshotChain({ chain: SOURCE, cwd: sandbox.root, dryRun: true, ...common });
		assert.equal(report.keptLayers.length, 1);
		assert.deepEqual(
			report.keptLayers.map((layer) => layer.keptBy),
			[[{ chain: "kept", generation: 1, snapshotId: report.keptLayers[0]?.keptBy[0]?.snapshotId }]],
		);
		assert.ok((report.keptLayers[0]?.storedBytes ?? 0) > 0);

		const env = { sandbox, common, mountA, imageA: initA.imagePath, outside: sandbox.root };
		const dry = await cli(env, ["--chain", SOURCE, "--dry-run"]);
		assert.equal(dry.code, 0);
		assert.match(dry.stdout, /1 of its layer\(s\) \(.+\) stay, because generations of other chains stack on them\./u);
		const json = await cli(env, ["--chain", SOURCE, "--dry-run", "--json"]);
		assert.equal(json.code, 0);
		const parsed = JSON.parse(json.stdout) as { keptLayers: readonly { keptBy: readonly { chain: string }[] }[] };
		assert.equal(parsed.keptLayers.length, 1);
		assert.equal(parsed.keptLayers[0]?.keptBy[0]?.chain, "kept");

		let collectStdout = "";
		let collectStderr = "";
		const collectCode = await runSnapshotsCommand(
			["cleanup", "-n", "--grace", "0", "--storage", env.common.snapshots.storage as string],
			{
				cwd: env.outside,
				agentDir: env.common.agentDir,
				env: {},
				stdout: (line) => {
					collectStdout += `${line}\n`;
				},
				stderr: (line) => {
					collectStderr += `${line}\n`;
				},
			},
		);
		assert.equal(collectCode, 0, collectStderr);
		assert.match(
			collectStdout,
			/2 layer\(s\) \(\d+ bytes\) of the generations a real run drops would stay stored, because kept generations stack on them\./u,
		);
		let collectJsonOut = "";
		const collectJsonCode = await runSnapshotsCommand(
			["cleanup", "--dry-run", "--grace", "0", "--json", "--storage", env.common.snapshots.storage as string],
			{
				cwd: env.outside,
				agentDir: env.common.agentDir,
				env: {},
				stdout: (line) => {
					collectJsonOut += `${line}\n`;
				},
				stderr: () => {},
			},
		);
		assert.equal(collectJsonCode, 0);
		const collectParsed = JSON.parse(collectJsonOut) as {
			keptLayers: readonly { rawBdiffSha256: string; storedBytes: number; keptBy: readonly { chain: string }[] }[];
		};
		assert.equal(collectParsed.keptLayers.length, 2);
		assert.ok(collectParsed.keptLayers.every((layer) => layer.storedBytes > 0));

		const realRemove = await cli(env, ["--chain", SOURCE, "--yes"]);
		assert.equal(realRemove.code, 0, realRemove.stderr);
		assert.match(realRemove.stdout, /^Removed chain source-chain/mu);
		assert.match(
			realRemove.stdout,
			/1 of its layer\(s\) \(.+\) stay, because generations of other chains stack on them\./u,
		);

		let realCleanupStdout = "";
		let realCleanupStderr = "";
		const realCleanupCode = await runSnapshotsCommand(
			["cleanup", "--grace", "0", "--no-active-writers", "--storage", env.common.snapshots.storage as string],
			{
				cwd: env.outside,
				agentDir: env.common.agentDir,
				env: {},
				stdout: (line) => {
					realCleanupStdout += `${line}\n`;
				},
				stderr: (line) => {
					realCleanupStderr += `${line}\n`;
				},
			},
		);
		assert.equal(realCleanupCode, 0, realCleanupStderr);
		assert.match(
			realCleanupStdout,
			/1 layer\(s\) \(\d+ bytes\) of the dropped generations stay stored, because kept generations stack on them\./u,
		);
	});
});
