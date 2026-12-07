import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	initSnapshotWorktree,
	isSnapshotError,
	loadNativeBlockdiff,
	readChainMarker,
	resolveWorktreeStateDir,
	saveSnapshotInternal,
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { tempOwnerTag } from "../../packages/coding-agent/src/core/snapshots/markers.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	IMAGE_BYTES,
	prepareTestBase,
	removeSnapshotSandboxes,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";
import { startStandInMountHelper } from "../helpers/stand-in-mount-helper.js";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	removeSnapshotSandboxes();
});

const RECORD = { v: 1, keyId: "0123456789abcdef", payload: "eyJnIjowfQ", signature: "c2ln" };

/** A host whose worktrees are mounted by a stand-in mount helper, in its slots folder. */
async function hostWithHelper() {
	const sandbox = createSnapshotSandbox("atomic-helper-edges-");
	const prepared = await prepareTestBase(sandbox, createMockMount().controller);
	const images = join(sandbox.root, "helper-images");
	const slots = join(sandbox.root, "slots");
	mkdirSync(images, { recursive: true });
	mkdirSync(slots, { recursive: true });
	const helper = await startStandInMountHelper({
		root: sandbox.root,
		images,
		slots,
		makeSlots: false,
		attest: true,
		onCleanup: (cleanup) => cleanups.push(cleanup),
	});
	const snapshots = {
		on: true,
		storage: sandbox.storeUrl,
		baseCacheDir: sandbox.baseCacheDir,
		imageDir: sandbox.imageDir,
		imageSizeBytes: IMAGE_BYTES,
		compression: "zstd" as const,
		mountHelper: helper.path,
		mountHelperImageDir: images,
		mountHelperSlotDir: slots,
	};
	const common = { snapshots, agentDir: sandbox.agentDir, env: {} };
	const stateDirOf = async (slot: string) =>
		(await resolveWorktreeStateDir(sandbox.imageDir, slot, snapshots)).stateDir;
	return {
		sandbox,
		prepared,
		helper,
		common,
		stateDirOf,
		slot: (name: string) => join(slots, `${name}.root`),
		image: (name: string) => join(images, `${name}.img`),
	};
}

type Host = Awaited<ReturnType<typeof hostWithHelper>>;

async function setUp(host: Host, name: string, chain = "chain-a") {
	await initSnapshotWorktree({
		cwd: host.slot(name),
		baseId: host.prepared.base.baseId,
		chain,
		imagePath: host.image(name),
		expect: RECORD,
		expectGeneration: 0,
		...host.common,
	});
}

describe.skipIf(process.platform === "win32")("a worktree the mount helper mounts", () => {
	test("is refused a chain the helper wouldn't accept when the host gave a record, and not checked without one", async () => {
		const host = await hostWithHelper();
		const init = (name: string, withRecord: boolean) =>
			initSnapshotWorktree({
				cwd: host.slot(name),
				baseId: host.prepared.base.baseId,
				chain: "Chain_A",
				imagePath: host.image(name),
				...(withRecord ? { expect: RECORD } : {}),
				...host.common,
			}).then(
				() => undefined,
				(error: unknown) => error,
			);
		const refused = await init("planner-1", true);
		assert.ok(isSnapshotError(refused), String(refused));
		assert.equal(refused.code, "invalid-setting");
		assert.match(
			refused.message,
			/^The mount helper keeps the chain with the image, and "Chain_A" isn't a chain it accepts/u,
		);
		assert.equal(existsSync(host.image("planner-1")), false, "refused before the image was made");
		assert.deepEqual(host.helper.requests, []);
		assert.equal(await init("planner-2", false), undefined);
	});

	test("keeps the image generation its record had after a save, since the helper's copy was read", async () => {
		const host = await hostWithHelper();
		await setUp(host, "planner-1");
		const stateDir = await host.stateDirOf(host.slot("planner-1"));
		assert.equal((await readChainMarker(stateDir))?.imageGeneration, 0);
		writeImageBlock(host.image("planner-1"), BLOCK * 4, 0xaa);
		const saved = await saveSnapshotInternal({ cwd: host.slot("planner-1"), turn: "turn-1", ...host.common });
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		const marker = await readChainMarker(stateDir);
		assert.equal(marker?.generation, 1);
		assert.equal(marker?.imageGeneration, 0);
		// Linux and macOS try the metadata engine first. Where it reads changes from shared extents (Linux XFS or btrfs with
		// reflinks, where this stand-in helper's copy shares the image's blocks) it needs no fallback. Elsewhere, and on
		// macOS, where the stand-in's copy is a full one, it falls back to reading the image, and the reason it gives is the
		// helper's, never a folder's limits.
		const probed = await loadNativeBlockdiff().blockdiffProbe(host.sandbox.root);
		assert.equal(
			saved.fallbackReason,
			probed.recommendedEngine === "metadata-only" && process.platform === "linux"
				? undefined
				: "the mount helper's copy is read through its descriptor, which has no folder to probe for shared extents; using content diffing",
		);
	});

	test("a save removes the image copies a killed save left in the worktree's state folder", async () => {
		const host = await hostWithHelper();
		await setUp(host, "planner-1");
		const stateDir = await host.stateDirOf(host.slot("planner-1"));
		const leftover = join(stateDir, `.atomic-clone-${2 ** 22 + 77}-${await tempOwnerTag()}-x.tmp`);
		writeFileSync(leftover, "a half-made copy");
		writeImageBlock(host.image("planner-1"), BLOCK * 4, 0xaa);
		const saved = await saveSnapshotInternal({ cwd: host.slot("planner-1"), turn: "turn-1", ...host.common });
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		assert.equal(existsSync(leftover), false);
	});

	test("whose record names an image outside the helper's images folder is refused as the helper would refuse it", async () => {
		const host = await hostWithHelper();
		await setUp(host, "planner-1");
		const stateDir = await host.stateDirOf(host.slot("planner-1"));
		const moved = join(host.sandbox.imageDir, "moved.img");
		mkdirSync(host.sandbox.imageDir, { recursive: true });
		copyFileSync(host.image("planner-1"), moved);
		await writeChainMarker(stateDir, { ...(await readChainMarker(stateDir))!, imagePath: moved });
		const saved = await saveSnapshotInternal({ cwd: host.slot("planner-1"), turn: "turn-1", ...host.common });
		assert.ok(!saved.saved && isSnapshotError(saved.error));
		assert.equal(saved.error.code, "invalid-setting");
		const images = join(host.sandbox.root, "helper-images");
		assert.equal(
			saved.error.message,
			`"${moved}" isn't directly inside the mount helper's images folder "${images}", so the helper would use a ` +
				`different image. Use ${join(images, "<id>.img")}.`,
		);
	});
});
