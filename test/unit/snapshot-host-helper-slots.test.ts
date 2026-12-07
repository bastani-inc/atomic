import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import {
	checkpointSnapshotBase,
	detachSnapshotImage,
	forkSnapshot,
	initSnapshotWorktree,
	isSnapshotError,
	publishSnapshotBaseFromHandle,
	quoteShellWord,
	readChainMarker,
	readRestoreMarker,
	releaseSnapshotBaseCheckpoint,
	resolveWorktreeStateDir,
	restoreSnapshotInternal,
	type SnapshotError,
	saveSnapshotInternal,
	snapshotHead,
	writeRestoreMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	IMAGE_BYTES,
	prepareTestBase,
	removeSnapshotSandboxes,
	type SnapshotSandbox,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";
import { startStandInMountHelper } from "../helpers/stand-in-mount-helper.js";

const servers: Server[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	while (servers.length > 0) {
		const server = servers.pop()!;
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	removeSnapshotSandboxes();
});

/**
 * A helper that answers a checkpoint with a clone's path and no descriptor, as only a Windows helper may. It keeps
 * every request.
 */
async function startPathOnlyHelper(sandbox: SnapshotSandbox): Promise<{
	readonly socketPath: string;
	readonly requests: Record<string, unknown>[];
}> {
	const socketPath = join(sandbox.root, "path-only.sock");
	const requests: Record<string, unknown>[] = [];
	const server = createServer((socket) => {
		let raw = "";
		socket.on("data", (chunk) => {
			raw += chunk.toString("utf8");
			const newline = raw.indexOf("\n");
			if (newline < 0) return;
			const request = JSON.parse(raw.slice(0, newline)) as Record<string, unknown>;
			requests.push(request);
			const answer =
				request.op === "checkpoint"
					? { ok: true, op: "checkpoint", clonePath: join(sandbox.root, "clone.img"), handle: "h-path" }
					: { ok: true, op: request.op };
			socket.end(`${JSON.stringify(answer)}\n`);
		});
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(socketPath, () => resolve()));
	return { socketPath, requests };
}

const RECORD = { v: 1, keyId: "0123456789abcdef", payload: "eyJnIjowfQ", signature: "c2ln" };

async function hostWithHelper(options: { readonly copyAttach?: boolean; readonly extraDescriptor?: boolean } = {}) {
	const sandbox = createSnapshotSandbox("atomic-host-slots-");
	const prepared = await prepareTestBase(sandbox, createMockMount().controller);
	const images = join(sandbox.root, "helper-images");
	const slots = join(sandbox.root, "slots");
	mkdirSync(images, { recursive: true });
	mkdirSync(slots, { recursive: true });
	// The stand-in never makes the slot's folder, so anything there afterwards was made by Atomic.
	const helper = await startStandInMountHelper({
		root: sandbox.root,
		images,
		slots,
		makeSlots: false,
		attest: true,
		...(options.copyAttach === true ? { copyAttach: true } : {}),
		...(options.extraDescriptor === true ? { extraDescriptor: true } : {}),
		onCleanup: (cleanup) => cleanups.push(cleanup),
	});
	const common = {
		snapshots: {
			on: true,
			storage: sandbox.storeUrl,
			baseCacheDir: sandbox.baseCacheDir,
			imageDir: sandbox.imageDir,
			imageSizeBytes: IMAGE_BYTES,
			compression: "zstd" as const,
			mountHelper: helper.path,
			mountHelperImageDir: images,
			mountHelperSlotDir: slots,
		},
		agentDir: sandbox.agentDir,
		env: {},
	};
	return {
		sandbox,
		prepared,
		helper,
		common,
		images,
		slot: (name: string) => join(slots, `${name}.root`),
		image: (name: string) => join(images, `${name}.img`),
		/** The private copy a copy-attaching helper mounts: where the worktree's edits land. */
		attachedCopy: (name: string) => join(sandbox.root, `${name}.attached`),
	};
}

async function refusal(run: () => Promise<unknown>): Promise<SnapshotError> {
	try {
		await run();
	} catch (error) {
		assert.ok(isSnapshotError(error), String(error));
		return error;
	}
	assert.fail("expected the run to refuse");
}

describe.skipIf(process.platform !== "linux")("descriptors a mount helper hands over that nothing asked for", () => {
	/** The stand-in's clones and images that a descriptor of this process still names. */
	function openHelperFiles(host: Awaited<ReturnType<typeof hostWithHelper>>): string[] {
		return readdirSync("/proc/self/fd")
			.map((fd) => {
				try {
					return readlinkSync(join("/proc/self/fd", fd));
				} catch {
					return "";
				}
			})
			.filter(
				(target) =>
					/\.helper-\d+( \(deleted\))?$/u.test(target) ||
					(target.startsWith(`${host.images}/`) && target.includes(".img")),
			);
	}

	test("are closed when the operation succeeds: attach, a save's checkpoint, a base checkpoint and open", async () => {
		const host = await hostWithHelper({ extraDescriptor: true });
		await initSnapshotWorktree({
			cwd: host.slot("planner-1"),
			baseId: host.prepared.base.baseId,
			chain: "chain-a",
			imagePath: host.image("planner-1"),
			expect: RECORD,
			expectGeneration: 0,
			...host.common,
		});
		writeImageBlock(host.image("planner-1"), BLOCK * 4, 0xaa);
		const saved = await saveSnapshotInternal({
			cwd: host.slot("planner-1"),
			imagePath: host.image("planner-1"),
			turn: "turn-1",
			...host.common,
		});
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		const ckpt = await checkpointSnapshotBase({ ...host.common, imagePath: host.image("planner-1") });
		const published = await publishSnapshotBaseFromHandle({ ...host.common, handle: ckpt.handle });
		assert.match(published.base.baseId, /\S/u);
		await releaseSnapshotBaseCheckpoint({ ...host.common, handle: ckpt.handle });
		assert.deepEqual(
			host.helper.ops.filter((op) => op !== "release"),
			["attach", "checkpoint", "checkpoint", "open"],
		);
		assert.deepEqual(openHelperFiles(host), []);
	});
});

describe.skipIf(process.platform === "win32")("a worktree in the mount helper's slot", () => {
	test("init attaches generation 0 against the record, names the chain, and makes no folder at the slot", async () => {
		const host = await hostWithHelper();
		await initSnapshotWorktree({
			cwd: host.slot("planner-1"),
			baseId: host.prepared.base.baseId,
			chain: "chain-a",
			imagePath: host.image("planner-1"),
			expect: RECORD,
			expectGeneration: 0,
			headMustBe: 0,
			...host.common,
		});
		assert.deepEqual(host.helper.requests, [
			{ op: "attach", imageId: "planner-1", slot: "planner-1", generation: 0, record: RECORD, chain: "chain-a" },
		]);
		assert.equal(existsSync(host.slot("planner-1")), false);
	});

	test("without --image, a slot's worktree uses the image named after the slot in the helper's images folder", async () => {
		const host = await hostWithHelper();
		const init = await initSnapshotWorktree({
			cwd: host.slot("planner-3"),
			baseId: host.prepared.base.baseId,
			chain: "chain-a",
			...host.common,
		});
		assert.equal(init.imagePath, host.image("planner-3"));
		assert.deepEqual(host.helper.requests, [{ op: "attach", imageId: "planner-3", slot: "planner-3" }]);
	});

	test("init refuses a worktree outside the slots folder before making an image", async () => {
		const host = await hostWithHelper();
		const error = await refusal(() =>
			initSnapshotWorktree({
				cwd: host.sandbox.mount("elsewhere"),
				baseId: host.prepared.base.baseId,
				chain: "chain-a",
				imagePath: host.image("planner-1"),
				expect: RECORD,
				...host.common,
			}),
		);
		assert.equal(error.code, "invalid-setting");
		assert.equal(existsSync(host.image("planner-1")), false);
		assert.deepEqual(host.helper.requests, []);
	});

	test("a save finds the worktree by its slot, even when the slot folder now resolves somewhere else", async () => {
		const host = await hostWithHelper();
		await initSnapshotWorktree({
			cwd: host.slot("planner-1"),
			baseId: host.prepared.base.baseId,
			chain: "chain-a",
			imagePath: host.image("planner-1"),
			expect: RECORD,
			expectGeneration: 0,
			...host.common,
		});
		const elsewhere = join(host.sandbox.root, "elsewhere");
		mkdirSync(elsewhere);
		symlinkSync(elsewhere, host.slot("planner-1"));
		writeImageBlock(host.image("planner-1"), BLOCK * 4, 0xaa);

		const saved = await saveSnapshotInternal({
			cwd: host.slot("planner-1"),
			imagePath: host.image("planner-1"),
			turn: "turn-1",
			helperBaseId: "builder-base-1",
			...host.common,
		});
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		assert.equal(saved.generation, 1);
		assert.deepEqual(saved.attestation, { generation: 1, baseId: "builder-base-1", turn: "turn-1" });
		assert.deepEqual(
			host.helper.requests.filter((r) => r.op === "checkpoint"),
			[
				{
					op: "checkpoint",
					imageId: "planner-1",
					generation: 1,
					baseId: "builder-base-1",
					chain: "chain-a",
					turn: "turn-1",
				},
			],
		);
	});

	test("restore into a folder outside the slots folder names that folder, before making an image", async () => {
		const host = await hostWithHelper();
		await initSnapshotWorktree({
			cwd: host.slot("planner-1"),
			baseId: host.prepared.base.baseId,
			chain: "chain-a",
			expect: RECORD,
			expectGeneration: 0,
			...host.common,
		});
		writeImageBlock(host.image("planner-1"), BLOCK * 4, 0xaa);
		const saved = await saveSnapshotInternal({ cwd: host.slot("planner-1"), ...host.common });
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		const imagesBefore = readdirSync(host.common.snapshots.mountHelperImageDir).sort();
		host.helper.clear();
		const elsewhere = join(host.sandbox.root, "elsewhere.root");
		const report = await restoreSnapshotInternal({
			cwd: elsewhere,
			chain: "chain-a",
			expect: RECORD,
			...host.common,
		});
		assert.equal(report.status, "conversation-only");
		if (report.status !== "conversation-only") throw new Error("unreachable");
		assert.equal(report.error?.code, "invalid-setting");
		assert.match(
			report.message,
			new RegExp(`^"${elsewhere}" isn't directly inside the mount helper's slots folder`, "u"),
		);
		assert.deepEqual(readdirSync(host.common.snapshots.mountHelperImageDir).sort(), imagesBefore);
		assert.deepEqual(host.helper.requests, []);
	});

	test("with a record, a restore refuses a chain the helper doesn't accept before making an image; without one, any chain restores", async () => {
		const host = await hostWithHelper();
		await initSnapshotWorktree({
			cwd: host.slot("planner-1"),
			baseId: host.prepared.base.baseId,
			chain: "chain-a",
			...host.common,
		});
		writeImageBlock(host.image("planner-1"), BLOCK * 4, 0xaa);
		const saved = await saveSnapshotInternal({ cwd: host.slot("planner-1"), ...host.common });
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		const forked = await forkSnapshot({ fromChain: "chain-a", chain: "Upper_Chain", ...host.common });
		assert.equal(forked.chain, "Upper_Chain");
		const imagesBefore = readdirSync(host.common.snapshots.mountHelperImageDir).sort();
		host.helper.clear();

		const refused = await restoreSnapshotInternal({
			cwd: host.slot("planner-2"),
			chain: "Upper_Chain",
			expect: RECORD,
			expectGeneration: 1,
			...host.common,
		});
		assert.equal(refused.status, "conversation-only");
		if (refused.status !== "conversation-only") throw new Error("unreachable");
		assert.equal(refused.error?.code, "invalid-setting");
		assert.equal(
			refused.message,
			'The mount helper keeps the chain with the image, and "Upper_Chain" isn\'t a chain it accepts: use lowercase ' +
				"letters, digits and dashes, at most 63, not starting with a dash.",
		);
		assert.deepEqual(readdirSync(host.common.snapshots.mountHelperImageDir).sort(), imagesBefore);
		assert.deepEqual(host.helper.requests, []);

		const restored = await restoreSnapshotInternal({
			cwd: host.slot("planner-3"),
			chain: "Upper_Chain",
			...host.common,
		});
		assert.equal(restored.status, "restored", restored.status === "conversation-only" ? restored.message : "");
		assert.deepEqual(host.helper.requests.at(-1), { op: "attach", imageId: "planner-3", slot: "planner-3" });
	});

	test("restore attaches the generation the record names, with the chain, into another slot", async () => {
		const host = await hostWithHelper();
		await initSnapshotWorktree({
			cwd: host.slot("planner-1"),
			baseId: host.prepared.base.baseId,
			chain: "chain-a",
			imagePath: host.image("planner-1"),
			expect: RECORD,
			expectGeneration: 0,
			...host.common,
		});
		writeImageBlock(host.image("planner-1"), BLOCK * 4, 0xaa);
		// No --image: the worktree's record names the image in the helper's folder.
		const saved = await saveSnapshotInternal({ cwd: host.slot("planner-1"), ...host.common });
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);

		const report = await restoreSnapshotInternal({
			cwd: host.slot("planner-2"),
			chain: "chain-a",
			generation: 1,
			imagePath: host.image("planner-2"),
			expect: RECORD,
			headMustBe: 1,
			...host.common,
		});
		assert.equal(report.status, "restored", report.status === "conversation-only" ? report.message : "");
		assert.deepEqual(host.helper.requests.at(-1), {
			op: "attach",
			imageId: "planner-2",
			slot: "planner-2",
			generation: 1,
			record: RECORD,
			chain: "chain-a",
		});
		assert.equal(existsSync(host.slot("planner-2")), false);
	});
});

describe.skipIf(process.platform === "win32")("a helper that attaches a private copy of the image", () => {
	test("a wake into the same slot builds the saved generation again instead of reusing the image there", async () => {
		const host = await hostWithHelper({ copyAttach: true });
		const slot = host.slot("planner-1");
		await initSnapshotWorktree({
			cwd: slot,
			baseId: host.prepared.base.baseId,
			chain: "chain-a",
			expect: RECORD,
			expectGeneration: 0,
			...host.common,
		});
		// The worktree's edits land in the helper's copy; the image in the images folder still holds generation 0.
		writeImageBlock(host.attachedCopy("planner-1"), BLOCK * 4, 0xaa);
		const saved = await saveSnapshotInternal({ cwd: slot, ...host.common });
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		assert.notEqual(readFileSync(host.image("planner-1"))[BLOCK * 4], 0xaa);
		await detachSnapshotImage({ imagePath: host.image("planner-1"), ...host.common });
		const requestsBefore = host.helper.requests.length;

		// The slot held a worktree Atomic set up, so the wake says so with force.
		const report = await restoreSnapshotInternal({
			cwd: slot,
			chain: "chain-a",
			generation: 1,
			expect: RECORD,
			expectGeneration: 1,
			headMustBe: 1,
			force: true,
			...host.common,
		});
		assert.equal(report.status, "restored", report.status === "conversation-only" ? report.message : "");
		// The helper attaches what was saved, not the image the slot had before (with no leading attach).
		assert.deepEqual(host.helper.ops.slice(requestsBefore), ["detach", "image-digest", "attach"]);
		assert.equal(readFileSync(host.image("planner-1"))[BLOCK * 4], 0xaa);
		assert.equal(readFileSync(host.attachedCopy("planner-1"))[BLOCK * 4], 0xaa);
	});
});

describe.skipIf(process.platform === "win32")("a restore into a slot Atomic set a worktree up in", () => {
	test("refuses without --force when the first restore into it stopped after placing its image, before recording the worktree", async () => {
		const host = await hostWithHelper({ copyAttach: true });
		const slotA = host.slot("planner-1");
		await initSnapshotWorktree({ cwd: slotA, baseId: host.prepared.base.baseId, chain: "chain-a", ...host.common });
		writeImageBlock(host.attachedCopy("planner-1"), BLOCK * 4, 0xaa);
		const saved = await saveSnapshotInternal({ cwd: slotA, ...host.common });
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		if (!saved.saved) throw new Error("unreachable");

		// A first restore into slot B placed generation 1's image, recorded that in its restore marker and had the helper
		// attach it, then stopped before it recorded the worktree: no chain marker. The helper's copy holds an edit no save
		// holds, while the image file and its digest are exactly as placed.
		const slotB = host.slot("planner-2");
		const imageB = host.image("planner-2");
		copyFileSync(host.image("planner-1"), imageB);
		writeImageBlock(imageB, BLOCK * 4, 0xaa);
		copyFileSync(imageB, host.attachedCopy("planner-2"));
		writeImageBlock(host.attachedCopy("planner-2"), BLOCK * 6, 0xcc);
		const { stateDir } = await resolveWorktreeStateDir(host.sandbox.imageDir, slotB, host.common.snapshots);
		await writeRestoreMarker(stateDir, {
			version: 2,
			chain: "chain-a",
			snapshotId: saved.snapshotId,
			generation: saved.generation,
			targetImagePath: imageB,
			phase: "installed",
			installedDigest: createHash("sha256").update(readFileSync(imageB)).digest("hex"),
			startedAt: new Date().toISOString(),
		});
		assert.equal(await readChainMarker(stateDir), undefined);
		const requestsBefore = host.helper.requests.length;

		const refused = await refusal(() => restoreSnapshotInternal({ cwd: slotB, chain: "chain-a", ...host.common }));
		assert.equal(refused.code, "chain-conflict");
		assert.match(refused.message, /it keeps no record of the files in a mount helper's slot/u);
		assert.equal(host.helper.requests.length, requestsBefore, "the helper was asked for nothing");
		assert.ok(existsSync(imageB), "the placed image is still there");
		assert.equal(readFileSync(host.attachedCopy("planner-2"))[BLOCK * 6], 0xcc);

		// Naming another image for the slot changes nothing: the slot is what was set up.
		const markerBefore = await readRestoreMarker(stateDir);
		const otherImage = await refusal(() =>
			restoreSnapshotInternal({ cwd: slotB, chain: "chain-a", imagePath: host.image("planner-3"), ...host.common }),
		);
		assert.equal(otherImage.code, "chain-conflict");
		assert.match(otherImage.message, /it keeps no record of the files in a mount helper's slot/u);
		assert.deepEqual(await readRestoreMarker(stateDir), markerBefore);
		assert.equal(host.helper.requests.length, requestsBefore, "the helper was asked for nothing");
		assert.ok(existsSync(imageB));
		assert.equal(existsSync(host.image("planner-3")), false);
		assert.equal(readFileSync(host.attachedCopy("planner-2"))[BLOCK * 6], 0xcc);

		// Opening a session there keeps the worktree as it is; --force restores it.
		const opened = await restoreSnapshotInternal({
			cwd: slotB,
			chain: "chain-a",
			allowOverwrite: false,
			...host.common,
		});
		assert.equal(opened.status, "conversation-only");
		if (opened.status !== "conversation-only") throw new Error("unreachable");
		assert.equal(opened.why, "kept");
		assert.equal(host.helper.requests.length, requestsBefore);
		const forced = await restoreSnapshotInternal({ cwd: slotB, chain: "chain-a", force: true, ...host.common });
		assert.equal(forced.status, "restored", forced.status === "conversation-only" ? forced.message : "");
	});

	test("refuses without --force before asking the helper anything, so edits in the helper's copy survive", async () => {
		const host = await hostWithHelper({ copyAttach: true });
		const slot = host.slot("planner-1");
		await initSnapshotWorktree({ cwd: slot, baseId: host.prepared.base.baseId, chain: "chain-a", ...host.common });
		writeImageBlock(host.attachedCopy("planner-1"), BLOCK * 4, 0xaa);
		const saved = await saveSnapshotInternal({ cwd: slot, ...host.common });
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		// An edit no save holds, in the copy the helper mounted; the image file still holds generation 0.
		writeImageBlock(host.attachedCopy("planner-1"), BLOCK * 5, 0xbb);
		const requestsBefore = host.helper.requests.length;

		const refused = await refusal(() => restoreSnapshotInternal({ cwd: slot, chain: "chain-a", ...host.common }));
		assert.equal(refused.code, "chain-conflict");
		assert.equal(
			refused.message,
			`"${slot}" holds a worktree of chain "chain-a" that Atomic set up, and Atomic can't tell whether it has unsaved changes: ` +
				"it keeps no record of the files in a mount helper's slot, and the helper may keep them in a copy of the image. Nothing was restored. " +
				`To keep any changes, save them first (\`atomic snapshots save --worktree ${quoteShellWord(slot)}\`, or \`atomic snapshots fork --new-chain --worktree ${quoteShellWord(slot)}\` when the chain's head has moved on); ` +
				`then, or right away to discard them, restore generation 1 with \`atomic snapshots restore --into ${quoteShellWord(slot)} --force\` (force: true).`,
		);
		assert.equal(host.helper.requests.length, requestsBefore);
		assert.equal(readFileSync(host.attachedCopy("planner-1"))[BLOCK * 5], 0xbb);

		// Opening a session there keeps the worktree as it is, and asks the helper for nothing either.
		const opened = await restoreSnapshotInternal({
			cwd: slot,
			chain: "chain-a",
			allowOverwrite: false,
			...host.common,
		});
		assert.deepEqual(opened, {
			status: "conversation-only",
			why: "kept",
			message:
				`"${slot}" holds a worktree of chain "chain-a" that Atomic set up, and Atomic can't tell whether it has unsaved changes: ` +
				"it keeps no record of the files in a mount helper's slot, and the helper may keep them in a copy of the image. " +
				"Atomic kept it as it is.",
		});
		assert.equal(host.helper.requests.length, requestsBefore);
		assert.equal(readFileSync(host.attachedCopy("planner-1"))[BLOCK * 5], 0xbb);

		const forced = await restoreSnapshotInternal({ cwd: slot, chain: "chain-a", force: true, ...host.common });
		assert.equal(forced.status, "restored", forced.status === "conversation-only" ? forced.message : "");
		assert.equal(readFileSync(host.attachedCopy("planner-1"))[BLOCK * 4], 0xaa);
		assert.notEqual(readFileSync(host.attachedCopy("planner-1"))[BLOCK * 5], 0xbb);
	});
});

describe.skipIf(process.platform === "win32")("head under a mount helper", () => {
	test("keeps the head's details but never claims the worktree is saved, since nothing records its files", async () => {
		const host = await hostWithHelper({ copyAttach: true });
		const slot = host.slot("planner-1");
		await initSnapshotWorktree({ cwd: slot, baseId: host.prepared.base.baseId, chain: "chain-a", ...host.common });
		const unverified = {
			reason: "unverified",
			message:
				"Atomic keeps no record of the files in a mount helper's slot, so it can't tell whether this worktree changed since it was last saved or restored.",
		};
		// A slot Atomic never set a worktree up in, on a chain with nothing stored: still not "saved".
		assert.deepEqual(await snapshotHead({ cwd: host.slot("planner-9"), chain: "chain-z", ...host.common }), {
			saved: false,
			snapshotId: null,
			chain: "chain-z",
			omitted: [unverified],
			changedPaths: [],
			changedCount: 0,
		});
		const fresh = await snapshotHead({ cwd: slot, ...host.common });
		assert.deepEqual(fresh, {
			saved: false,
			snapshotId: null,
			chain: "chain-a",
			baseId: host.prepared.base.baseId,
			omitted: [unverified],
			changedPaths: [],
			changedCount: 0,
		});

		writeImageBlock(host.attachedCopy("planner-1"), BLOCK * 4, 0xaa);
		const saved = await saveSnapshotInternal({ cwd: slot, ...host.common });
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		// An edit lands in the helper's copy; the image file Atomic could look at doesn't move.
		writeImageBlock(host.attachedCopy("planner-1"), BLOCK * 5, 0xbb);
		const head = await snapshotHead({ cwd: slot, ...host.common });
		assert.equal(head.saved, false);
		assert.equal(head.snapshotId, saved.snapshotId);
		assert.equal(head.head?.generation, 1);
		assert.deepEqual(head.saved ? [] : head.omitted, [unverified]);
		// A slot Atomic never set a worktree up in, on the same chain: the stored head, and still unverified.
		const fresh9 = await snapshotHead({ cwd: host.slot("planner-9"), chain: "chain-a", ...host.common });
		assert.equal(fresh9.saved, false);
		assert.equal(fresh9.snapshotId, saved.snapshotId);
		assert.equal(fresh9.head?.generation, 1);
		assert.deepEqual(fresh9.saved ? [] : fresh9.omitted, [unverified]);
	});
});

describe.skipIf(process.platform === "win32")("a host's own mount controller with a mount helper also set", () => {
	test("treats an image in the helper's images folder as outside the image folder, as any other path", async () => {
		const host = await hostWithHelper();
		const common = {
			...host.common,
			snapshots: { ...host.common.snapshots, mountController: createMockMount().controller },
		};
		const outside = (error: SnapshotError) =>
			error.code === "invalid-setting" && error.message.includes("is outside snapshots.imageDir");
		const init = await refusal(() =>
			initSnapshotWorktree({
				cwd: join(host.sandbox.root, "wt"),
				baseId: host.prepared.base.baseId,
				chain: "chain-a",
				imagePath: host.image("planner-1"),
				...common,
			}),
		);
		assert.ok(outside(init), init.message);
		const restore = await refusal(() =>
			restoreSnapshotInternal({
				cwd: join(host.sandbox.root, "wt"),
				chain: "chain-a",
				imagePath: host.image("planner-1"),
				...common,
			}),
		);
		assert.ok(outside(restore), restore.message);
		assert.equal(existsSync(host.image("planner-1")), false);
		assert.deepEqual(host.helper.requests, []);
	});
});

describe.skipIf(process.platform === "win32")("what the host keeps away from the helper's slot", () => {
	test("init, save and restore keep no listing of a slot's files", async () => {
		const host = await hostWithHelper();
		mkdirSync(host.slot("planner-1"));
		writeFileSync(join(host.slot("planner-1"), "notes.txt"), "the helper's mount");
		await initSnapshotWorktree({
			cwd: host.slot("planner-1"),
			baseId: host.prepared.base.baseId,
			chain: "chain-a",
			...host.common,
		});
		const markerOf = async (slot: string) =>
			readChainMarker(
				(await resolveWorktreeStateDir(host.sandbox.imageDir, host.slot(slot), host.common.snapshots)).stateDir,
			);
		assert.equal((await markerOf("planner-1"))?.generation, 0);
		assert.equal((await markerOf("planner-1"))?.worktreeListingDigest, undefined);

		writeImageBlock(host.image("planner-1"), BLOCK * 4, 0xaa);
		const saved = await saveSnapshotInternal({ cwd: host.slot("planner-1"), ...host.common });
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		assert.equal((await markerOf("planner-1"))?.generation, 1);
		assert.equal((await markerOf("planner-1"))?.worktreeListingDigest, undefined);

		mkdirSync(host.slot("planner-2"));
		writeFileSync(join(host.slot("planner-2"), "notes.txt"), "another mount");
		const restored = await restoreSnapshotInternal({ cwd: host.slot("planner-2"), chain: "chain-a", ...host.common });
		assert.equal(restored.status, "restored", restored.status === "conversation-only" ? restored.message : "");
		assert.equal((await markerOf("planner-2"))?.generation, 1);
		assert.equal((await markerOf("planner-2"))?.worktreeListingDigest, undefined);
	});

	test("a restore over a slot whose image already holds the head refuses, since nothing records its files, and --force restores it", async () => {
		const host = await hostWithHelper();
		const slot = host.slot("planner-1");
		await initSnapshotWorktree({ cwd: slot, baseId: host.prepared.base.baseId, chain: "chain-a", ...host.common });
		writeImageBlock(host.image("planner-1"), BLOCK * 4, 0xaa);
		const saved = await saveSnapshotInternal({ cwd: slot, ...host.common });
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		const restored = await restoreSnapshotInternal({ cwd: host.slot("planner-2"), chain: "chain-a", ...host.common });
		assert.equal(restored.status, "restored", restored.status === "conversation-only" ? restored.message : "");
		await detachSnapshotImage({ imagePath: host.image("planner-2"), ...host.common });

		// The helper's mount at the slot, with an edit no save holds, as Atomic would see it if it looked.
		mkdirSync(host.slot("planner-2"));
		writeFileSync(join(host.slot("planner-2"), "notes.txt"), "an edit no save holds");
		const requestsBefore = host.helper.requests.length;
		const refused = await refusal(() =>
			restoreSnapshotInternal({ cwd: host.slot("planner-2"), chain: "chain-a", ...host.common }),
		);
		assert.equal(refused.code, "chain-conflict");
		assert.equal(
			refused.message,
			`"${host.slot("planner-2")}" holds a worktree of chain "chain-a" that Atomic set up, and Atomic can't tell whether it has unsaved changes: ` +
				"it keeps no record of the files in a mount helper's slot, and the helper may keep them in a copy of the image. Nothing was restored. " +
				`To keep any changes, save them first (\`atomic snapshots save --worktree ${quoteShellWord(host.slot("planner-2"))}\`, or \`atomic snapshots fork --new-chain --worktree ${quoteShellWord(host.slot("planner-2"))}\` when the chain's head has moved on); ` +
				`then, or right away to discard them, restore generation 1 with \`atomic snapshots restore --into ${quoteShellWord(host.slot("planner-2"))} --force\` (force: true).`,
		);
		// Refused before the helper was asked for anything.
		assert.equal(host.helper.requests.length, requestsBefore);

		const forced = await restoreSnapshotInternal({
			cwd: host.slot("planner-2"),
			chain: "chain-a",
			force: true,
			...host.common,
		});
		assert.equal(forced.status, "restored", forced.status === "conversation-only" ? forced.message : "");
		assert.deepEqual(host.helper.requests.at(-1), { op: "attach", imageId: "planner-2", slot: "planner-2" });

		// Opening a session keeps the worktree as it is.
		await detachSnapshotImage({ imagePath: host.image("planner-2"), ...host.common });
		const opened = await restoreSnapshotInternal({
			cwd: host.slot("planner-2"),
			chain: "chain-a",
			allowOverwrite: false,
			...host.common,
		});
		assert.equal(opened.status === "conversation-only" ? opened.why : opened.status, "kept");
	});

	test("a forced restore over a slot whose image holds the head makes no folder at the slot", async () => {
		const host = await hostWithHelper();
		await initSnapshotWorktree({
			cwd: host.slot("planner-1"),
			baseId: host.prepared.base.baseId,
			chain: "chain-a",
			...host.common,
		});
		writeImageBlock(host.image("planner-1"), BLOCK * 4, 0xaa);
		const saved = await saveSnapshotInternal({ cwd: host.slot("planner-1"), ...host.common });
		assert.ok(saved.saved, saved.saved ? "" : saved.error.message);
		const restored = await restoreSnapshotInternal({ cwd: host.slot("planner-2"), chain: "chain-a", ...host.common });
		assert.equal(restored.status, "restored", restored.status === "conversation-only" ? restored.message : "");
		await detachSnapshotImage({ imagePath: host.image("planner-2"), ...host.common });
		const requestsBefore = host.helper.requests.length;

		const forced = await restoreSnapshotInternal({
			cwd: host.slot("planner-2"),
			chain: "chain-a",
			force: true,
			...host.common,
		});
		assert.equal(forced.status, "restored", forced.status === "conversation-only" ? forced.message : "");
		assert.deepEqual(host.helper.ops.slice(requestsBefore), ["detach", "image-digest", "attach"]);
		assert.deepEqual(host.helper.requests.at(-1), { op: "attach", imageId: "planner-2", slot: "planner-2" });
		assert.equal(existsSync(host.slot("planner-2")), false);
	});

	test("save refuses a worktree outside the slots folder before anything is stored, even a new base", async () => {
		const host = await hostWithHelper();
		const baseImage = join(host.sandbox.root, "new-base.img");
		writeFileSync(baseImage, Buffer.alloc(4 * BLOCK, 0x20));
		writeFileSync(host.image("planner-9"), Buffer.alloc(4 * BLOCK, 0x20));
		const storeBefore = readdirSync(host.sandbox.storeDir, { recursive: true }).sort();

		const saved = await saveSnapshotInternal({
			cwd: host.sandbox.mount("elsewhere"),
			chain: "chain-z",
			imagePath: host.image("planner-9"),
			baseImagePath: baseImage,
			...host.common,
		});

		assert.equal(saved.saved, false);
		if (saved.saved) throw new Error("unreachable");
		assert.equal(saved.error.code, "invalid-setting");
		assert.deepEqual(readdirSync(host.sandbox.storeDir, { recursive: true }).sort(), storeBefore);
		assert.deepEqual(host.helper.requests, []);
	});

	test("a checkpoint answered with a path and no descriptor is refused, given back, and nothing is stored", async () => {
		const host = await hostWithHelper();
		await initSnapshotWorktree({
			cwd: host.slot("planner-1"),
			baseId: host.prepared.base.baseId,
			chain: "chain-a",
			...host.common,
		});
		writeImageBlock(host.image("planner-1"), BLOCK * 4, 0xaa);
		const pathOnly = await startPathOnlyHelper(host.sandbox);
		const storeBefore = readdirSync(host.sandbox.storeDir, { recursive: true }).sort();

		const saved = await saveSnapshotInternal({
			cwd: host.slot("planner-1"),
			...host.common,
			snapshots: { ...host.common.snapshots, mountHelper: pathOnly.socketPath },
		});

		assert.equal(saved.saved, false);
		if (saved.saved) throw new Error("unreachable");
		assert.equal(saved.error.code, "io");
		assert.match(saved.error.message, /without a file descriptor/u);
		assert.deepEqual(
			pathOnly.requests.map((request) => request.op),
			["checkpoint", "release"],
		);
		assert.deepEqual(pathOnly.requests[1], { op: "release", handle: "h-path" });
		assert.deepEqual(readdirSync(host.sandbox.storeDir, { recursive: true }).sort(), storeBefore);
	});
});

describe.skipIf(process.platform === "win32")("host commands that only talk to the mount helper", () => {
	async function cli(args: string[], env: NodeJS.ProcessEnv, cwd: string) {
		const lines: string[] = [];
		const code = await runSnapshotsCommand(args, {
			cwd,
			agentDir: join(cwd, "agent"),
			env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags", ...env },
			stdout: (line) => lines.push(line),
			stderr: (line) => lines.push(`stderr: ${line}`),
		});
		return { code, lines };
	}

	test("detach names the image by its ID in the helper's images folder, and running it again is safe", async () => {
		const host = await hostWithHelper();
		await initSnapshotWorktree({
			cwd: host.slot("planner-1"),
			baseId: host.prepared.base.baseId,
			chain: "chain-a",
			imagePath: host.image("planner-1"),
			expect: RECORD,
			expectGeneration: 0,
			...host.common,
		});
		host.helper.clear();
		const detach = () =>
			cli(
				["host", "detach", "--image", host.image("planner-1"), "--json"],
				{
					ATOMIC_SNAPSHOTS_MOUNT_HELPER: host.helper.path,
					ATOMIC_SNAPSHOTS_MOUNT_HELPER_IMAGE_DIR: host.common.snapshots.mountHelperImageDir,
				},
				host.sandbox.root,
			);
		const first = await detach();
		assert.equal(first.code, 0, first.lines.join("\n"));
		assert.equal(JSON.parse(first.lines.join("\n")).alreadyDetached, false);
		// The helper now answers that the image isn't attached: that is done, not a failure.
		const again = await detach();
		assert.equal(again.code, 0, again.lines.join("\n"));
		assert.equal(JSON.parse(again.lines.join("\n")).alreadyDetached, true);
		assert.deepEqual(host.helper.requests, [
			{ op: "detach", imageId: "planner-1" },
			{ op: "detach", imageId: "planner-1" },
		]);
	});

	test("detach without a mount helper refuses and says how to name one", async () => {
		const host = await hostWithHelper();
		const { code, lines } = await cli(["host", "detach", "--image", host.image("planner-1")], {}, host.sandbox.root);
		assert.equal(code, 1);
		assert.match(lines.join("\n"), /Pass --mount-helper <socket>/u);
		assert.deepEqual(host.helper.requests, []);
	});

	test("host init sends the helper a record, its generation and the chain only when --expect is given", async () => {
		const host = await hostWithHelper();
		const flags = (slot: string) => [
			"host",
			"init",
			"--base",
			host.prepared.base.baseId,
			"--worktree",
			host.slot(slot),
			"--chain",
			`chain-${slot}`,
			"--mount-helper",
			host.helper.path,
			"--mount-helper-image-dir",
			host.common.snapshots.mountHelperImageDir,
			"--mount-helper-slot-dir",
			host.common.snapshots.mountHelperSlotDir,
			"--storage",
			host.sandbox.storeUrl,
			"--json",
		];
		const env = {
			ATOMIC_SNAPSHOTS_BASE_CACHE_DIR: host.sandbox.baseCacheDir,
			ATOMIC_SNAPSHOTS_IMAGE_DIR: host.sandbox.imageDir,
		};
		const plain = await cli(flags("planner-1"), env, host.sandbox.root);
		assert.equal(plain.code, 0, plain.lines.join("\n"));
		assert.deepEqual(host.helper.requests.at(-1), { op: "attach", imageId: "planner-1", slot: "planner-1" });

		const record = join(host.sandbox.root, "record.json");
		writeFileSync(record, JSON.stringify(RECORD));
		const expected = await cli(
			[...flags("planner-2"), "--expect", record, "--expect-generation", "0"],
			env,
			host.sandbox.root,
		);
		assert.equal(expected.code, 0, expected.lines.join("\n"));
		assert.deepEqual(host.helper.requests.at(-1), {
			op: "attach",
			imageId: "planner-2",
			slot: "planner-2",
			generation: 0,
			record: RECORD,
			chain: "chain-planner-2",
		});
	});

	test("host checkpoint and publish take the helper, its images folder and storage from flags alone, and publish through the descriptor", async () => {
		const host = await hostWithHelper();
		writeFileSync(host.image("base-job-1"), Buffer.alloc(1024 * 1024, 7));
		const flags = ["--mount-helper", host.helper.path, "--json"];
		const checkpoint = await cli(
			[
				"host",
				"checkpoint",
				"--mount-helper-image-dir",
				host.common.snapshots.mountHelperImageDir,
				"--image",
				host.image("base-job-1"),
				...flags,
			],
			{},
			host.sandbox.root,
		);
		assert.equal(checkpoint.code, 0, checkpoint.lines.join("\n"));
		assert.equal((JSON.parse(checkpoint.lines.join("\n")) as { handle: unknown }).handle, "h-1");
		assert.deepEqual(host.helper.requests[0], { op: "checkpoint", imageId: "base-job-1" });

		const published = await cli(
			["host", "publish", "--handle", '"h-1"', "--storage", host.sandbox.storeUrl, ...flags],
			{},
			host.sandbox.root,
		);
		assert.equal(published.code, 0, published.lines.join("\n"));
		const { base } = JSON.parse(published.lines.join("\n")) as { base: { baseId: string; rawSha256: string } };
		assert.match(base.baseId, /^base-[0-9a-f]{32}$/u);
		assert.deepEqual(host.helper.requests.at(-1), { op: "open", handle: "h-1" });
		assert.ok(existsSync(join(host.sandbox.storeDir, "bases", `${base.baseId}.json`)));
	});

	test("host checkpoint prints the commands that publish or release the copy, and publishing a released copy says to keep a new one", async () => {
		const host = await hostWithHelper();
		writeFileSync(host.image("base-job-1"), Buffer.alloc(1024 * 1024, 7));
		const helperFlags = ["--mount-helper", host.helper.path];
		const checkpoint = await cli(
			[
				"host",
				"checkpoint",
				"--mount-helper-image-dir",
				host.common.snapshots.mountHelperImageDir,
				"--image",
				host.image("base-job-1"),
				...helperFlags,
			],
			{},
			host.sandbox.root,
		);
		assert.deepEqual(checkpoint, {
			code: 0,
			lines: [
				'checkpoint kept by the mount helper as "h-1"',
				// Each command passes the handle as JSON, quoted for the shell.
				"Publish it with `atomic snapshots host publish --handle '\"h-1\"'`, or let the helper delete it with `atomic snapshots host release --handle '\"h-1\"'`.",
			],
		});

		const release = ["host", "release", "--handle", '"h-1"', ...helperFlags];
		assert.equal((await cli(release, {}, host.sandbox.root)).code, 0);
		const published = await cli(
			["host", "publish", "--handle", '"h-1"', "--storage", host.sandbox.storeUrl, ...helperFlags],
			{},
			host.sandbox.root,
		);
		assert.deepEqual(published, {
			code: 1,
			lines: [
				'stderr: Error (not-mounted): The mount helper no longer keeps a copy under handle "h-1": it was released, or the helper let it go. ' +
					"Keep a new copy with `atomic snapshots host checkpoint --image IMAGE_PATH`, then publish the handle it prints. " +
					"The helper said: no clone",
			],
		});
	});
});
