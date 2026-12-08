import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { afterEach, describe, test } from "vitest";
import { chainHeadObjectKey } from "../../packages/coding-agent/src/core/snapshot-storage/types.js";
import { quoteShellWord, readBackingFileStamp } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	forkSnapshotInternal,
	initSnapshotWorktree,
	initSnapshotWorktreeInternal,
	isSnapshotError,
	listSnapshots,
	listSnapshotsInternal,
	resolveWorktreeStateDir,
	restoreSnapshot,
	restoreSnapshotInternal,
	rollbackSnapshotInternal,
	saveSnapshot,
	saveSnapshotInternal,
	writeRestoreMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { moveNoReplace, publishNewFile } from "../../packages/coding-agent/src/core/snapshots/restore-slot.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	prepareTestBase,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";

const CHAIN = "caller-words";

afterEach(() => {
	removeSnapshotSandboxes();
});

/** A worktree on `CHAIN` with generation 1 saved, set up through the SDK with a mount controller that mounts nothing. */
async function savedWorktree() {
	const sandbox = createSnapshotSandbox("atomic-caller-words-");
	const mock = createMockMount();
	const snapshots = snapshotSettings(sandbox, mock.controller);
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	writeImageBlock(init.imagePath, BLOCK * 4, 0xaa);
	const gen1 = await saveSnapshot({ cwd: mountA, chain: CHAIN, ...common });
	if (!gen1.saved) throw gen1.error;
	return { sandbox, mock, snapshots, common, prepared, mountA, imageA: init.imagePath, gen1 };
}

/** The message `run` is refused with. */
async function refusal(run: () => Promise<unknown>): Promise<string> {
	try {
		await run();
	} catch (error) {
		assert.ok(isSnapshotError(error), String(error));
		return error.message;
	}
	assert.fail("expected a refusal");
}

describe("snapshot errors name the options of the surface that called", () => {
	test("init over a worktree image already there: the SDK call, or init again with --force", async () => {
		const env = await savedWorktree();
		const asked = { cwd: env.mountA, baseId: env.prepared.base.baseId, chain: CHAIN, ...env.common };
		const kept = `"${env.imageA}" already holds a worktree image, so init left it as it is. To keep it, mount it with \`atomic snapshots restore --into ${quoteShellWord(env.mountA)}\`; to replace it with a fresh copy of base ${env.prepared.base.baseId}, losing what it holds that no snapshot saved, `;
		assert.equal(
			await refusal(() => initSnapshotWorktree(asked)),
			`${kept}call initSnapshotWorktree again with \`force: true\`.`,
		);
		assert.equal(
			await refusal(() => initSnapshotWorktreeInternal({ ...asked, cli: {} })),
			`${kept}run init again with --force.`,
		);
		assert.equal(
			await refusal(() => initSnapshotWorktreeInternal({ ...asked, surface: "rpc" })),
			`${kept}run \`atomic snapshots init --base <baseId> --force\`.`,
			"RPC has no init, so a host on RPC is given the command",
		);
	});

	test("a save whose chain head is gone from storage says how to start another chain with the caller's options", async () => {
		const env = await savedWorktree();
		rmSync(join(env.sandbox.storeDir, ...chainHeadObjectKey(CHAIN).split("/")));
		const missing = `Chain "${CHAIN}" head is missing from storage although this worktree holds generation 1. If this storage is new or was emptied on purpose, start a new chain: `;
		// The storage comes from the command line's own --storage: a retry has to keep it, so the advice keeps the options.
		const { storage, ...withoutStorage } = env.common.snapshots;
		const cliOptions = { cwd: env.mountA, ...env.common, snapshots: withoutStorage, cli: { storage } };
		const rpcOptions = { cwd: env.mountA, ...env.common, surface: "rpc" as const };
		const refusals = async () => {
			const named = [
				await saveSnapshot({ cwd: env.mountA, chain: CHAIN, ...env.common }),
				await saveSnapshotInternal({ ...cliOptions, cli: { storage, chain: CHAIN } }),
				await saveSnapshotInternal({ ...rpcOptions, rpc: { chain: CHAIN } }),
			];
			const fromMarker = [
				await saveSnapshot({ cwd: env.mountA, ...env.common }),
				await saveSnapshotInternal(cliOptions),
				await saveSnapshotInternal(rpcOptions),
			];
			// A session's own chain, here another one than the worktree's record names: `newChain` would move to it.
			const sessionChain = await saveSnapshotInternal({
				cwd: env.mountA,
				...env.common,
				defaultChain: "session-chain",
			});
			return [...named, ...fromMarker, sessionChain].map((report) =>
				report.saved ? "saved" : report.error.message,
			);
		};
		// A chain the caller named stays the same under `newChain`, so only a new ID starts another chain; with the chain
		// from the worktree's record, `newChain` mints a new one. No advice deletes the record the worktree is found by.
		assert.deepEqual(await refusals(), [
			`${missing}pass a new \`chain\` with the same options.`,
			`${missing}run the save again with --chain <new id> and its other options kept.`,
			`${missing}send set_snapshots with a new \`chain\`, then save_snapshot again.`,
			`${missing}pass \`newChain: true\` with the same options.`,
			`${missing}run the save again with --new-chain added and its other options kept.`,
			`${missing}pass \`newChain: true\` with the same options.`,
			`${missing}pass a new \`chain\` with the same options.`,
		]);

		// Following the advice for a named chain starts another chain, and the missing one stays missing.
		const fresh = await saveSnapshotInternal({ ...cliOptions, cli: { storage, chain: "fresh-chain" } });
		assert.equal(fresh.saved, true, fresh.saved ? "" : fresh.error.message);
		if (!fresh.saved) throw new Error("unreachable");
		assert.deepEqual([fresh.chain, fresh.generation], ["fresh-chain", 1]);
		assert.equal(existsSync(join(env.sandbox.storeDir, ...chainHeadObjectKey(CHAIN).split("/"))), false);
	});

	test("following the advice for a chain from the worktree's record starts a chain with a new ID", async () => {
		const env = await savedWorktree();
		rmSync(join(env.sandbox.storeDir, ...chainHeadObjectKey(CHAIN).split("/")));
		const { storage, ...withoutStorage } = env.common.snapshots;
		const retried = await saveSnapshotInternal({
			cwd: env.mountA,
			...env.common,
			snapshots: withoutStorage,
			cli: { storage },
			newChain: true,
		});
		assert.equal(retried.saved, true, retried.saved ? "" : retried.error.message);
		if (!retried.saved) throw new Error("unreachable");
		assert.notEqual(retried.chain, CHAIN);
		assert.equal(retried.generation, 1);
		assert.equal(existsSync(join(env.sandbox.storeDir, ...chainHeadObjectKey(CHAIN).split("/"))), false);
	});

	test("a list with no chain known asks for the caller's chain option", async () => {
		const env = await savedWorktree();
		const elsewhere = env.sandbox.mount("not-a-worktree");
		const tail =
			" (or set ATOMIC_SNAPSHOTS_CHAIN); `atomic snapshots status` or the `atomic snapshots save` output in the worktree you saved from prints it.";
		assert.equal(
			await refusal(() => listSnapshots({ cwd: elsewhere, ...env.common })),
			`This checkout has no snapshot chain yet. Pass \`chain\`${tail}`,
		);
		assert.equal(
			await refusal(() => listSnapshotsInternal({ cwd: elsewhere, ...env.common, cli: {} })),
			`This checkout has no snapshot chain yet. Pass --chain <id>${tail}`,
		);
	});

	test("a restore into a folder where another image is mounted offers another folder only where the caller can name one", async () => {
		const env = await savedWorktree();
		const mountB = env.sandbox.mount("b");
		const otherImage = join(env.sandbox.root, "other.img");
		const controller = { ...env.mock.controller, mountedImagePath: async () => otherImage };
		const snapshots = { ...env.snapshots, mountController: controller };
		const busy = `"${mountB}" already has another disk image mounted ("${otherImage}"); restoring here would hide or detach it. Unmount it first`;
		const asked = { cwd: mountB, chain: CHAIN, ...env.common, snapshots };
		assert.equal(
			await refusal(() => restoreSnapshot(asked)),
			`${busy}, or restore into another directory with \`into\`.`,
		);
		assert.equal(
			await refusal(() => restoreSnapshotInternal({ ...asked, cli: {} })),
			`${busy}, or restore into another directory with --into.`,
		);
		assert.equal(
			await refusal(() => rollbackSnapshotInternal({ ...asked, generation: 1, surface: "rpc" })),
			`${busy}.`,
		);

		// A non-path sentinel (e.g. a native mount whose backing file could not be identified) is refused as
		// chain-conflict without attempting to canonicalize it as a filesystem path.
		const unknownController = { ...env.mock.controller, mountedImagePath: async () => "loop-device:7:3" };
		const unknownRefusal = await refusal(() =>
			restoreSnapshot({ ...asked, snapshots: { ...env.snapshots, mountController: unknownController } }),
		);
		assert.match(unknownRefusal, /backing image could not be identified \("loop-device:7:3"\)/u);

		// A custom SDK mount controller returning a valid relative path to the same image still resolves normally.
		const currentImage = env.mock.mounted.get(env.mountA);
		assert.ok(currentImage !== undefined);
		const relativeController = {
			...env.mock.controller,
			mountedImagePath: async () => relative(process.cwd(), currentImage),
		};
		const restored = await restoreSnapshot({
			cwd: env.mountA,
			chain: CHAIN,
			...env.common,
			snapshots: { ...env.snapshots, mountController: relativeController },
		});
		assert.equal(restored.status, "current");
	});

	test("an RPC fork whose restore refuses names RPC's options, not the SDK's", async () => {
		const env = await savedWorktree();
		const mountB = env.sandbox.mount("b");
		const otherImage = join(env.sandbox.root, "other.img");
		const controller = { ...env.mock.controller, mountedImagePath: async () => otherImage };
		const snapshots = { ...env.snapshots, mountController: controller };
		const busy = `"${mountB}" already has another disk image mounted ("${otherImage}"); restoring here would hide or detach it. Unmount it first`;
		const asked = { cwd: mountB, fromChain: CHAIN, ...env.common, snapshots };
		// The fork published its new chain before the restore refused, so the refusal names that chain and the command that
		// restores it there, a whole command, which reads the same from any surface.
		const forked = (message: string, why: string): string => {
			const [, chain, snapshot] =
				/^Forked chain \S+ generation 1 to the new chain (\S+) \((snap-[0-9a-f]+)\), /u.exec(message) ?? [];
			return (
				`Forked chain ${CHAIN} generation 1 to the new chain ${chain} (${snapshot}), but its files couldn't be put in ${mountB}: ` +
				`${why} Fix that, then run \`atomic snapshots restore --snapshots --chain ${chain} --into ${quoteShellWord(mountB)}\`.`
			);
		};
		// The RPC fork takes its settings from RPC's own layer, and its restore must still speak RPC: no `into` to offer.
		const rpc = await refusal(() => forkSnapshotInternal({ ...asked, surface: "rpc", rpc: {} }));
		assert.equal(rpc, forked(rpc, `${busy}.`));
		const sdk = await refusal(() => forkSnapshotInternal(asked));
		assert.equal(sdk, forked(sdk, `${busy}, or restore into another directory with \`into\`.`));
	});

	test("an interrupted restore that left two images offers force only where the caller can force", async () => {
		for (const surface of ["sdk", "cli", "rpc"] as const) {
			const env = await savedWorktree();
			const mountB = env.sandbox.mount("b");
			const woke = await restoreSnapshot({ cwd: mountB, chain: CHAIN, ...env.common });
			if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
			const { stateDir } = await resolveWorktreeStateDir(env.sandbox.imageDir, mountB);
			const aside = join(
				dirname(woke.imagePath),
				`.atomic-restore-prev-${2 ** 22 + 5}-${randomUUID()}${extname(woke.imagePath)}`,
			);
			const originalStamp = await readBackingFileStamp(woke.imagePath);
			env.mock.mounted.delete(mountB);
			renameSync(woke.imagePath, aside);
			copyFileSync(aside, woke.imagePath);
			writeImageBlock(woke.imagePath, BLOCK * 9, 0x99);
			await writeRestoreMarker(stateDir, {
				version: 2,
				chain: CHAIN,
				snapshotId: env.gen1.snapshotId,
				generation: 1,
				phase: "swapping",
				startedAt: new Date().toISOString(),
				targetImagePath: woke.imagePath,
				originalStamp,
				backupImagePath: aside,
			});
			const asked = { cwd: mountB, chain: CHAIN, ...env.common };
			const message = await refusal(() =>
				surface === "sdk"
					? restoreSnapshot(asked)
					: surface === "cli"
						? restoreSnapshotInternal({ ...asked, cli: {} })
						: rollbackSnapshotInternal({ ...asked, generation: 1, surface }),
			);
			const retry = `Keep the one you want at "${woke.imagePath}", delete the other, then retry`;
			const fix = {
				sdk: `${retry}, or pass \`force: true\` to restore over "${woke.imagePath}" and delete "${aside}".`,
				cli: `${retry}, or pass --force to restore over "${woke.imagePath}" and delete "${aside}".`,
				rpc: `${retry}.`,
			}[surface];
			assert.ok(message.endsWith(fix), `${surface}: ${message}`);
			assert.ok(message.startsWith(`An earlier restore into "${woke.imagePath}" was interrupted.`), message);
			assert.deepEqual(readFileSync(aside).length > 0, true);
		}
	});

	test("a save that scans for secrets and would upload a base names the caller's base option", async () => {
		const env = await savedWorktree();
		const image = join(env.sandbox.root, "raw.img");
		copyFileSync(env.imageA, image);
		const secrets = join(env.sandbox.root, "secrets.json");
		writeFileSync(secrets, JSON.stringify({ values: ["s3cr3t-value"] }), { mode: 0o600 });
		chmodSync(secrets, 0o600);
		const refused =
			"A save that scans for secrets can't also upload a new base, because the scan reads only what changed against the base. Publish the base first (`atomic snapshots base create`), then save with ";
		for (const [layers, base] of [
			[{}, "`baseId`"],
			[{ cli: {} }, "--base <baseId>"],
			[{ surface: "rpc" }, "`atomic snapshots save --base <baseId>`"],
		] as const) {
			const report = await saveSnapshotInternal({
				cwd: env.sandbox.mount("raw"),
				chain: "raw-chain",
				imagePath: image,
				baseImagePath: env.prepared.localBasePath,
				scanSecretsFile: secrets,
				...env.common,
				...layers,
			});
			assert.equal(report.saved, false);
			if (!report.saved) assert.equal(report.error.message, `${refused}${base}. Nothing was uploaded.`);
		}
	});

	test("a move the file system can't make without replacing offers force only where the caller can force", async () => {
		const sandbox = createSnapshotSandbox("atomic-caller-words-move-");
		const from = join(sandbox.root, "image.img");
		writeFileSync(from, "image");
		const to = join(sandbox.root, "no-such-folder", "image.img");
		for (const [force, fix] of [
			["--force", ", or pass --force to replace what is at the target."],
			["`force: true`", ", or pass `force: true` to replace what is at the target."],
			[undefined, "."],
		] as const) {
			for (const move of [() => moveNoReplace(from, to, force), () => publishNewFile(from, to, undefined, force)]) {
				const message = await refusal(move);
				assert.ok(
					message.startsWith(`Can't move "${from}" to "${to}" without risking replacing a file there: `),
					message,
				);
				assert.ok(
					message.endsWith(`Keep snapshots.imageDir on a local file system (ext4, XFS, APFS or NTFS)${fix}`),
					message,
				);
			}
		}
	});
});
