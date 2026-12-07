import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test } from "vitest";
import {
	forkSnapshot,
	initSnapshotWorktree,
	isSnapshotError,
	listSnapshots,
	resolveWorktreeStateDir,
	restoreSnapshot,
	saveSnapshot,
	writeRestoreMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { forkSnapshotInternal } from "../../packages/coding-agent/src/core/snapshots/restore.js";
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
	removeSnapshotSandboxes();
});

const SOURCE = "source-chain";

async function twoGenerations() {
	const sandbox = createSnapshotSandbox("atomic-fork-");
	const mock = createMockMount();
	const snapshots = snapshotSettings(sandbox, mock.controller);
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const mountA = sandbox.mount("a");
	const initA = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: SOURCE, ...common });
	writeImageBlock(initA.imagePath, BLOCK * 4, 0xa1);
	const gen1 = await saveSnapshot({ cwd: mountA, chain: SOURCE, ...common });
	if (!gen1.saved) throw gen1.error;
	writeImageBlock(initA.imagePath, BLOCK * 4, 0xa2);
	const gen2 = await saveSnapshot({ cwd: mountA, chain: SOURCE, ...common });
	if (!gen2.saved) throw gen2.error;
	return { sandbox, mock, snapshots, common, prepared, mountA, imageA: initA.imagePath, gen1, gen2 };
}

function forkTempLeftovers(imageDir: string): string[] {
	const dir = join(imageDir, ".atomic-fork-tmp");
	return existsSync(dir) ? readdirSync(dir) : [];
}

describe("forking a stored generation", () => {
	test("copies the newest generation into a new chain without touching the source", async () => {
		const env = await twoGenerations();
		const forked = await forkSnapshot({ fromChain: SOURCE, chain: "  copy-1  ", ...env.common });

		assert.equal(forked.chain, "copy-1");
		assert.equal(forked.generation, 1);
		assert.match(forked.snapshotId, /^snap-[0-9a-f]{32}$/u);
		assert.notEqual(forked.snapshotId, env.gen2.snapshotId);
		assert.equal(forked.baseId, env.prepared.base.baseId);
		assert.deepEqual(forked.forkedFrom, { chain: SOURCE, generation: 2, snapshotId: env.gen2.snapshotId });
		assert.equal(forked.restored, undefined);
		assert.deepEqual(forkTempLeftovers(env.sandbox.imageDir), []);

		const copy = await listSnapshots({ cwd: env.mountA, chain: "copy-1", ...env.common });
		assert.equal(copy.head?.generation, 1);
		assert.deepEqual(
			copy.generations.map((g) => g.generation),
			[1],
		);
		assert.deepEqual(copy.generations[0]!.forkedFrom, forked.forkedFrom);
		const source = await listSnapshots({ cwd: env.mountA, chain: SOURCE, ...env.common });
		assert.equal(source.head?.snapshotId, env.gen2.snapshotId);

		const woke = await restoreSnapshot({ cwd: env.sandbox.mount("w"), chain: "copy-1", ...env.common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xa2));
	});

	test("forks an older generation by number or by snapshot id and restores it into a worktree", async () => {
		const env = await twoGenerations();
		const mountB = env.sandbox.mount("b");
		const byNumber = await forkSnapshot({
			fromChain: SOURCE,
			chain: "old-1",
			generation: 1,
			cwd: mountB,
			...env.common,
		});
		assert.deepEqual(byNumber.forkedFrom, { chain: SOURCE, generation: 1, snapshotId: env.gen1.snapshotId });
		assert.equal(byNumber.restored?.status, "restored");
		if (byNumber.restored?.status !== "restored") throw new Error("unreachable");
		assert.equal(byNumber.restored.chain, "old-1");
		assert.deepEqual(readImageSlice(byNumber.restored.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xa1));

		const byId = await forkSnapshot({
			fromChain: SOURCE,
			chain: "old-2",
			snapshotId: env.gen1.snapshotId,
			into: env.sandbox.mount("c"),
			...env.common,
		});
		assert.equal(byId.forkedFrom.generation, 1);
		assert.equal(byId.restored?.status, "restored");
	});

	test("restores the fork into a folder even with snapshots turned off in settings, and reports how long it took", async () => {
		const env = await twoGenerations();
		const before = performance.now();
		const forked = await forkSnapshot({
			fromChain: SOURCE,
			chain: "restored-while-off",
			into: env.sandbox.mount("off"),
			...env.common,
			snapshots: { ...env.snapshots, on: false },
		});
		const took = performance.now() - before;
		assert.equal(forked.restored?.status, "restored", JSON.stringify(forked.restored));
		if (forked.restored?.status !== "restored") return;
		assert.deepEqual(readImageSlice(forked.restored.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xa2));
		assert.ok(forked.ms >= 0 && forked.ms <= Math.ceil(took), `${forked.ms} ms of ${took}`);
	});

	test("mints a chain name when none is given", async () => {
		const env = await twoGenerations();
		const forked = await forkSnapshot({
			fromChain: SOURCE,
			...env.common,
			snapshots: { ...env.snapshots, chain: undefined },
		});
		assert.match(forked.chain, /^chain-[0-9a-f]{16}$/u);
	});

	test("refuses to overwrite a chain that already exists and to fork an empty chain", async () => {
		const env = await twoGenerations();
		await assert.rejects(
			forkSnapshot({ fromChain: SOURCE, chain: SOURCE, ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "chain-conflict" &&
				error.conflict === "head-advanced" &&
				error.headGeneration === 2 &&
				error.expectedGeneration === 0 &&
				error.retryable === false &&
				error.message ===
					`Target fork chain "${SOURCE}" already has a live head (generation 2); fork refuses to overwrite an existing chain.`,
		);
		await assert.rejects(
			forkSnapshot({ fromChain: "nothing-here", chain: "new-x", ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "base-unavailable" &&
				error.retryable === false &&
				error.message === 'Source chain "nothing-here" has no snapshots to fork.',
		);
		await assert.rejects(
			forkSnapshot({ fromChain: SOURCE, chain: "new-y", generation: 7, ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "generation-not-found" &&
				error.message ===
					`Generation 7 does not exist on chain "${SOURCE}"; its newest generation is 2. Run \`atomic snapshots list --chain ${SOURCE}\` to see the generations you can restore or fork.`,
		);
		assert.deepEqual(forkTempLeftovers(env.sandbox.imageDir), []);
	});

	test("needs storage for both the target and the source", async () => {
		const env = await twoGenerations();
		await assert.rejects(
			forkSnapshot({
				fromChain: SOURCE,
				chain: "x",
				...env.common,
				snapshots: { ...env.snapshots, storage: undefined },
			}),
			(error) =>
				isSnapshotError(error) &&
				error.code === "no-storage" &&
				error.message.startsWith(
					"Snapshots are turned on by the SDK option snapshots.on, but no snapshot storage is set, so no snapshots are being saved (no-storage).",
				),
		);
		await assert.rejects(
			forkSnapshot({
				fromChain: SOURCE,
				chain: "x",
				fromSnapshots: { ...env.snapshots, storage: undefined },
				...env.common,
			}),
			(error) =>
				isSnapshotError(error) &&
				error.code === "no-storage" &&
				error.message.startsWith(
					"Snapshots are turned on by the SDK option snapshots.on, but no snapshot storage is set, so no snapshots are being saved (no-storage).",
				),
		);
	});

	test("copies every object into another store so the fork restores from it alone", async () => {
		const env = await twoGenerations();
		const otherDir = join(env.sandbox.root, "other-store");
		const other = { ...env.snapshots, storage: pathToFileURL(otherDir).toString() };

		const forked = await forkSnapshot({
			fromChain: SOURCE,
			chain: "moved",
			fromSnapshots: env.snapshots,
			snapshots: other,
			agentDir: env.sandbox.agentDir,
			env: {},
		});
		assert.equal(forked.generation, 1);
		rmSync(env.sandbox.storeDir, { recursive: true, force: true });

		const woke = await restoreSnapshot({
			cwd: env.sandbox.mount("far"),
			chain: "moved",
			snapshots: { ...other, baseCacheDir: join(env.sandbox.root, "far-bases") },
			agentDir: env.sandbox.agentDir,
			env: {},
		});
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		assert.equal(woke.baseCacheHit, false);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xa2));
	});

	test("refuses to copy a source object whose bytes no longer match its address, and publishes nothing", async () => {
		const env = await twoGenerations();
		const manifest = JSON.parse(
			readFileSync(join(env.sandbox.storeDir, "manifests", `${env.gen2.snapshotId}.json`), "utf8"),
		) as { diff: { chunks: { dataKey: string }[] } };
		const chunk = join(env.sandbox.storeDir, ...manifest.diff.chunks[0]!.dataKey.split("/"));
		const bytes = readFileSync(chunk);
		bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 0xff;
		writeFileSync(chunk, bytes);
		const otherDir = join(env.sandbox.root, "damaged-copy-store");
		const other = { ...env.snapshots, storage: pathToFileURL(otherDir).toString() };

		await assert.rejects(
			forkSnapshot({
				fromChain: SOURCE,
				chain: "damaged",
				fromSnapshots: env.snapshots,
				snapshots: other,
				agentDir: env.sandbox.agentDir,
				env: {},
			}),
			(error) =>
				(error as { code?: unknown }).code === "corrupt" &&
				String((error as Error).message).startsWith(
					`Checksum mismatch reading snapshot object "${manifest.diff.chunks[0]!.dataKey}"`,
				),
		);
		const listed = await listSnapshots({
			cwd: env.mountA,
			chain: "damaged",
			snapshots: other,
			agentDir: env.sandbox.agentDir,
			env: {},
		});
		assert.deepEqual(listed.generations, []);
	});

	test("re-uses objects already in the target store and reports a missing source object", async () => {
		const env = await twoGenerations();
		const otherDir = join(env.sandbox.root, "other-store");
		const other = { ...env.snapshots, storage: pathToFileURL(otherDir).toString() };
		cpSync(join(env.sandbox.storeDir, "data"), join(otherDir, "data"), { recursive: true });
		const forked = await forkSnapshot({
			fromChain: SOURCE,
			chain: "warm",
			fromSnapshots: env.snapshots,
			snapshots: other,
			agentDir: env.sandbox.agentDir,
			env: {},
		});
		assert.equal(forked.generation, 1);

		const manifest = JSON.parse(
			readFileSync(join(env.sandbox.storeDir, "manifests", `${env.gen2.snapshotId}.json`), "utf8"),
		) as { diff: { chunks: { dataKey: string }[] } };
		const chunkKey = manifest.diff.chunks[0]!.dataKey;
		rmSync(join(env.sandbox.storeDir, ...chunkKey.split("/")));
		const coldDir = join(env.sandbox.root, "cold-store");
		await assert.rejects(
			forkSnapshot({
				fromChain: SOURCE,
				chain: "cold",
				fromSnapshots: env.snapshots,
				snapshots: { ...env.snapshots, storage: pathToFileURL(coldDir).toString() },
				agentDir: env.sandbox.agentDir,
				env: {},
			}),
			(error) =>
				isSnapshotError(error) &&
				error.code === "base-unavailable" &&
				error.retryable === true &&
				error.message ===
					`Cannot fork chain "${SOURCE}" generation 2: source object "${chunkKey}" is missing (it may have been pruned; retry the fork).`,
		);
		const cold = await listSnapshots({
			cwd: env.mountA,
			chain: "cold",
			snapshots: { ...env.snapshots, storage: pathToFileURL(coldDir).toString() },
			agentDir: env.sandbox.agentDir,
			env: {},
		});
		assert.deepEqual(cold.generations, []);
		assert.deepEqual(forkTempLeftovers(env.sandbox.imageDir), []);
	});

	test("forks a chain whose base is kept in other storage, or publishes an older generation of it again, and either restores from both", async () => {
		const sandbox = createSnapshotSandbox("atomic-fork-base-elsewhere-");
		const mock = createMockMount();
		const prepared = await prepareTestBase(sandbox, mock.controller);
		const chainsDir = join(sandbox.root, "chains-store");
		const snapshots = {
			...snapshotSettings(sandbox, mock.controller),
			storage: pathToFileURL(chainsDir).toString(),
			baseStorage: sandbox.storeUrl,
		};
		const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
		const mountA = sandbox.mount("a");
		const init = await initSnapshotWorktree({ cwd: mountA, baseId: prepared.base.baseId, chain: SOURCE, ...common });
		writeImageBlock(init.imagePath, BLOCK * 4, 0xb1);
		writeImageBlock(init.imagePath, BLOCK * 9, 0xb2);
		const saved = await saveSnapshot({ cwd: mountA, chain: SOURCE, ...common });
		if (!saved.saved) throw saved.error;

		const forked = await forkSnapshot({ fromChain: SOURCE, chain: "forked", ...common });
		assert.equal(forked.generation, 1);
		const woke = await restoreSnapshot({ cwd: sandbox.mount("b"), chain: "forked", ...common });
		if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xb1));
		assert.deepEqual(readImageSlice(woke.imagePath, BLOCK * 9), Buffer.alloc(BLOCK, 0xb2));
		assert.equal(
			existsSync(join(chainsDir, ...prepared.base.compactKey.split("/"))),
			false,
			"the base stays where it is",
		);

		// An older generation of such a chain is published again as its head, and restores from both storages too.
		writeImageBlock(init.imagePath, BLOCK * 4, 0xb3);
		const second = await saveSnapshot({ cwd: mountA, chain: SOURCE, ...common });
		if (!second.saved) throw second.error;
		const rolledBack = await restoreSnapshot({ cwd: sandbox.mount("c"), chain: SOURCE, generation: 1, ...common });
		if (rolledBack.status !== "restored") throw new Error(`unexpected ${rolledBack.status}`);
		assert.equal(rolledBack.generation, 3);
		const again = await restoreSnapshot({ cwd: sandbox.mount("d"), chain: SOURCE, ...common });
		if (again.status !== "restored") throw new Error(`unexpected ${again.status}`);
		assert.equal(again.generation, 3);
		assert.deepEqual(readImageSlice(again.imagePath, BLOCK * 4), Buffer.alloc(BLOCK, 0xb1));
	});
});

describe("forking local worktree edits", () => {
	test("asks for a source chain or a new chain, by the names of the SDK's options", async () => {
		const env = await twoGenerations();
		await assert.rejects(
			forkSnapshot({ cwd: env.mountA, ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "no-chain" &&
				error.retryable === false &&
				error.message ===
					"Specify `fromChain` to fork a stored generation, or `newChain: true` to fork this worktree's local state into a new chain.",
		);
	});

	test("saves the worktree as generation 1 of a new chain and records where it came from", async () => {
		const env = await twoGenerations();
		writeImageBlock(env.imageA, BLOCK * 8, 0xb8);
		const forked = await forkSnapshot({ newChain: true, cwd: env.mountA, chain: " rescue ", ...env.common });
		assert.equal(forked.chain, "rescue");
		assert.equal(forked.generation, 1);
		assert.deepEqual(forked.forkedFrom, { chain: SOURCE, generation: 2, snapshotId: env.gen2.snapshotId });
		const source = await listSnapshots({ cwd: env.mountA, chain: SOURCE, ...env.common });
		assert.equal(source.head?.generation, 2);

		const minted = await forkSnapshot({
			newChain: true,
			cwd: env.mountA,
			...env.common,
			snapshots: { ...env.snapshots, chain: undefined },
		});
		assert.match(minted.chain, /^chain-[0-9a-f]{16}$/u);
		assert.deepEqual(minted.forkedFrom, { chain: "rescue", generation: 1, snapshotId: forked.snapshotId });
	});

	test("records a local origin for an image that was never on a chain", async () => {
		const env = await twoGenerations();
		const loose = join(env.sandbox.root, "loose.img");
		cpSync(env.imageA, loose);
		const looseBase = join(env.sandbox.root, "loose-base.img");
		cpSync(env.imageA, looseBase);
		chmodSync(looseBase, 0o600);
		writeImageBlock(looseBase, BLOCK * 30, 0x30);
		const forked = await forkSnapshot({
			newChain: true,
			cwd: env.sandbox.mount("loose"),
			chain: "from-loose",
			imagePath: loose,
			baseImagePath: looseBase,
			...env.common,
		});
		assert.deepEqual(forked.forkedFrom, { chain: "local", generation: 0, snapshotId: "" });
		assert.equal(forked.generation, 1);
	});

	test("saves even with snapshots turned off in settings, and reports how long it took", async () => {
		const env = await twoGenerations();
		writeImageBlock(env.imageA, BLOCK * 8, 0xb8);
		const before = performance.now();
		const forked = await forkSnapshot({
			newChain: true,
			cwd: env.mountA,
			chain: "while-off",
			...env.common,
			snapshots: { ...env.snapshots, on: false },
		});
		const took = performance.now() - before;
		assert.equal(forked.chain, "while-off");
		assert.equal(forked.generation, 1);
		assert.ok(forked.ms >= 0 && forked.ms <= Math.ceil(took), `${forked.ms} ms of ${took}`);
	});

	test("sets what it needs in the settings layer its caller's settings came in, so a filter of layers keeps both", async () => {
		const env = await twoGenerations();
		writeImageBlock(env.imageA, BLOCK * 8, 0xb8);
		// An SDK caller allowing only SDK settings: the fork's own settings come in that layer too.
		const fromSdk = await forkSnapshot({
			newChain: true,
			cwd: env.mountA,
			chain: "sdk-only",
			agentDir: env.sandbox.agentDir,
			env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "sdk" },
			snapshots: { ...env.snapshots, on: false },
		});
		assert.equal(fromSdk.chain, "sdk-only");
		// Atomic's CLI: its flags carry the fork's settings, and the SDK settings it was given still apply.
		const fromCli = await forkSnapshotInternal({
			newChain: true,
			cwd: env.mountA,
			chain: "from-flags",
			agentDir: env.sandbox.agentDir,
			env: {},
			cli: {},
			snapshots: env.snapshots,
		});
		assert.equal(fromCli.chain, "from-flags");
	});

	test("refuses to fork local changes onto a chain that already exists, and leaves that chain as it was", async () => {
		const env = await twoGenerations();
		writeImageBlock(env.imageA, BLOCK * 8, 0xb8);
		await assert.rejects(
			forkSnapshot({ newChain: true, cwd: env.mountA, chain: SOURCE, ...env.common }),
			(error) =>
				isSnapshotError(error) &&
				error.code === "chain-conflict" &&
				error.message.startsWith(`Chain "${SOURCE}" already has a live head in storage (generation 2,`) &&
				error.message.endsWith("newChain refuses to overwrite an existing chain."),
		);
		const source = await listSnapshots({ cwd: env.mountA, chain: SOURCE, ...env.common });
		assert.equal(source.head?.generation, 2);
	});

	test("passes on the reason a local fork could not be saved", async () => {
		const env = await twoGenerations();
		const { stateDir } = await resolveWorktreeStateDir(env.sandbox.imageDir, env.mountA);
		await writeRestoreMarker(stateDir, {
			version: 2,
			chain: SOURCE,
			snapshotId: env.gen2.snapshotId,
			generation: 2,
			startedAt: new Date().toISOString(),
		});
		await assert.rejects(
			forkSnapshot({ newChain: true, cwd: env.mountA, chain: "blocked", ...env.common }),
			(error) => isSnapshotError(error) && error.code === "restore-incomplete",
		);
	});
});

describe("the image path a fork is given", () => {
	/** The refusal of an image path outside the image folder, as init, restore and fork give it. */
	const outsideRefusal = (outside: string, imageDir: string) =>
		`The image path "${outside}" is outside snapshots.imageDir (${imageDir}), where Atomic keeps worktree images. ` +
		`Choose a path in ${imageDir}, leave --image (imagePath) out to use the default one there, or set ` +
		`snapshots.imageDir to ${dirname(outside)}.`;

	test("comes second to a missing target storage, which is refused first", async () => {
		const env = await twoGenerations();
		const outside = join(env.sandbox.root, "outside", "wt.img");
		await assert.rejects(
			forkSnapshot({
				fromChain: SOURCE,
				fromSnapshots: env.snapshots,
				chain: "c-no-storage",
				into: env.sandbox.mount("g"),
				imagePath: outside,
				...env.common,
				snapshots: { ...env.snapshots, storage: undefined },
			}),
			(error) => isSnapshotError(error) && error.code === "no-storage",
		);
	});

	test("is checked before the chain is published when the fork restores into the folder it runs in", async () => {
		const env = await twoGenerations();
		const outside = join(env.sandbox.root, "outside", "wt.img");
		await assert.rejects(
			forkSnapshot({
				fromChain: SOURCE,
				chain: "c-here",
				cwd: env.sandbox.mount("d"),
				imagePath: outside,
				...env.common,
			}),
			(error) =>
				isSnapshotError(error) &&
				error.code === "invalid-setting" &&
				error.message === outsideRefusal(outside, env.sandbox.imageDir),
		);
		assert.equal((await listSnapshots({ cwd: env.mountA, chain: "c-here", ...env.common })).head, undefined);
	});

	test("is checked before the chain is published with a host's controller, even with a mount helper set", async () => {
		const env = await twoGenerations();
		const outside = join(env.sandbox.root, "outside", "wt.img");
		const withHelper = {
			...env.common,
			snapshots: { ...env.snapshots, mountHelper: join(env.sandbox.root, "no-such-helper.sock") },
		};
		await assert.rejects(
			forkSnapshot({
				fromChain: SOURCE,
				chain: "c-hosted",
				into: env.sandbox.mount("e"),
				imagePath: outside,
				...withHelper,
			}),
			(error) =>
				isSnapshotError(error) &&
				error.code === "invalid-setting" &&
				error.message === outsideRefusal(outside, env.sandbox.imageDir),
		);
		assert.equal((await listSnapshots({ cwd: env.mountA, chain: "c-hosted", ...env.common })).head, undefined);
	});

	test("may have any extension with a host's controller, which decides how its images are named", async () => {
		const env = await twoGenerations();
		const named = join(env.sandbox.imageDir, "wt.bin");
		const forked = await forkSnapshot({
			fromChain: SOURCE,
			chain: "c-named",
			into: env.sandbox.mount("f"),
			imagePath: named,
			...env.common,
		});
		assert.equal(forked.restored?.status, "restored", JSON.stringify(forked.restored));
		if (forked.restored?.status !== "restored") return;
		assert.equal(forked.restored.imagePath, named);
	});

	test("isn't checked or used by a fork that restores nowhere", async () => {
		const env = await twoGenerations();
		const outside = join(env.sandbox.root, "outside", "wt.img");
		const forked = await forkSnapshot({ fromChain: SOURCE, chain: "c-nowhere", imagePath: outside, ...env.common });
		assert.equal(forked.restored, undefined);
		assert.equal(existsSync(outside), false);
		assert.equal((await listSnapshots({ cwd: env.mountA, chain: "c-nowhere", ...env.common })).head?.generation, 1);
	});
});
