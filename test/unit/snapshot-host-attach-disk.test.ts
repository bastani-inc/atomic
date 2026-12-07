import assert from "node:assert/strict";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { runSnapshotsCommand } from "../../packages/coding-agent/src/cli/snapshots-command.js";
import { createSocketMountController } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	initSnapshotWorktree,
	isSnapshotError,
	restoreSnapshotInternal,
	saveSnapshot,
	saveSnapshotInternal,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { DISK_ATTACHMENT_FILENAME, diskStateDir } from "../../packages/coding-agent/src/core/snapshots/markers.js";
import { lockWorktree } from "../../packages/coding-agent/src/core/snapshots/restore-slot.js";
import { ProjectTrustStore } from "../../packages/coding-agent/src/core/trust-manager.js";
import {
	BLOCK,
	createMockMount,
	createSnapshotSandbox,
	IMAGE_BYTES,
	prepareTestBase,
	removeSnapshotSandboxes,
	snapshotSettings,
	writeImageBlock,
} from "../helpers/snapshot-image-fixtures.js";
import { startStandInMountHelper } from "../helpers/stand-in-mount-helper.js";

const cleanups: (() => Promise<void> | void)[] = [];

/** The words of a command line as a POSIX shell splits them: `'...'` quoting, as error messages write it. */
function shellWords(command: string): string[] {
	return (command.match(/(?:'(?:[^']|'\\'')*'|\S)+/gu) ?? []).map((word) =>
		word.startsWith("'") ? word.slice(1, -1).replace(/'\\''/gu, "'") : word,
	);
}

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!();
	removeSnapshotSandboxes();
});

const CHAIN = "vm-disk";
const RECORD = { v: 1, keyId: "0123456789abcdef", payload: "eyJnIjoxfQ", signature: "c2ln" };

/** A chain saved at generation 1 on another machine, and a host whose mount helper attaches virtual machines' disks. */
async function vmHost(
	options: { readonly diskMemory?: boolean; readonly slots?: boolean; readonly legacyDisks?: boolean } = {},
) {
	const sandbox = createSnapshotSandbox("atomic-attach-disk-");
	const mock = createMockMount();
	const elsewhere = { snapshots: snapshotSettings(sandbox, mock.controller), agentDir: sandbox.agentDir, env: {} };
	const prepared = await prepareTestBase(sandbox, mock.controller);
	const init = await initSnapshotWorktree({
		cwd: sandbox.mount("a"),
		baseId: prepared.base.baseId,
		chain: CHAIN,
		...elsewhere,
	});
	writeImageBlock(init.imagePath, BLOCK * 5, 0x5a);
	const saved = await saveSnapshot({ cwd: sandbox.mount("a"), chain: CHAIN, ...elsewhere });
	if (!saved.saved) throw saved.error;

	const images = join(sandbox.root, "helper-images");
	const slots = join(sandbox.root, "slots");
	mkdirSync(images);
	mkdirSync(slots);
	const helper = await startStandInMountHelper({
		root: sandbox.root,
		images,
		slots,
		makeSlots: false,
		attest: true,
		...(options.diskMemory === true ? { diskMemory: true } : {}),
		...(options.legacyDisks === true ? { legacyDisks: true } : {}),
		onCleanup: (cleanup) => cleanups.push(cleanup),
	});
	const host = {
		snapshots: {
			on: true,
			storage: sandbox.storeUrl,
			baseCacheDir: sandbox.baseCacheDir,
			imageDir: join(sandbox.root, "host-state"),
			imageSizeBytes: IMAGE_BYTES,
			compression: "zstd" as const,
			mountHelper: helper.path,
			mountHelperImageDir: images,
			...(options.slots === false ? {} : { mountHelperSlotDir: slots }),
		},
		agentDir: sandbox.agentDir,
		env: {},
	};
	return { sandbox, helper, host, images, slots, savedImage: init.imagePath };
}

describe.skipIf(process.platform === "win32")("a host restore of a virtual machine's disk", () => {
	test("builds the disk in the helper's images folder and asks the helper to attach it, with no slot", async () => {
		const vm = await vmHost();
		const report = await restoreSnapshotInternal({
			cwd: vm.sandbox.root,
			chain: CHAIN,
			imagePath: join(vm.images, "disk-1.img"),
			attachDisk: true,
			expect: RECORD,
			expectGeneration: 1,
			...vm.host,
		});
		assert.equal(report.status, "restored", report.status === "conversation-only" ? report.message : "");
		if (report.status !== "restored") throw new Error("unreachable");
		assert.deepEqual(report.attachedDisk, { resumesFromMemory: false });
		const attaches = vm.helper.requests.filter((request) => request.op === "attach-disk");
		assert.deepEqual(attaches, [{ op: "attach-disk", imageId: "disk-1", generation: 1, record: RECORD }]);
		assert.ok(!vm.helper.ops.includes("attach"), vm.helper.ops.join(", "));
		assert.deepEqual(readFileSync(join(vm.images, "disk-1.img")), readFileSync(vm.savedImage));
		// Nothing is made where a slot would be: the helper attaches a disk, not a folder.
		assert.equal(existsSync(join(vm.slots, "disk-1.root")), false);
	});

	test("takes its settings from where it was asked, never from a settings file in the record's slot folder", async () => {
		const vm = await vmHost();
		const other = await startStandInMountHelper({
			root: join(vm.sandbox.root, "other-helper"),
			images: vm.images,
			slots: vm.slots,
			name: "other",
			makeSlots: false,
			onCleanup: (cleanup) => cleanups.push(cleanup),
		});
		// The host names its helper in its own settings; a trusted settings file in the record's slot folder names another.
		const { mountHelper, ...snapshots } = vm.host.snapshots;
		writeFileSync(join(vm.sandbox.agentDir, "settings.json"), JSON.stringify({ snapshots: { mountHelper } }));
		const slot = join(vm.slots, "disk-1.root");
		mkdirSync(join(slot, ".atomic"), { recursive: true });
		writeFileSync(join(slot, ".atomic", "settings.json"), JSON.stringify({ snapshots: { mountHelper: other.path } }));
		new ProjectTrustStore(vm.sandbox.agentDir).set(slot, true);
		const report = await restoreSnapshotInternal({
			cwd: vm.sandbox.root,
			chain: CHAIN,
			imagePath: join(vm.images, "disk-1.img"),
			attachDisk: true,
			expect: RECORD,
			expectGeneration: 1,
			...vm.host,
			snapshots,
		});
		assert.equal(report.status, "restored", report.status === "conversation-only" ? report.message : "");
		assert.deepEqual(
			vm.helper.requests.filter((request) => request.op === "attach-disk").map((request) => request.imageId),
			["disk-1"],
		);
		assert.deepEqual(other.ops, []);
	});

	test("reports a memory snapshot the helper verified", async () => {
		const vm = await vmHost({ diskMemory: true });
		const report = await restoreSnapshotInternal({
			cwd: vm.sandbox.root,
			chain: CHAIN,
			imagePath: join(vm.images, "disk-1.img"),
			attachDisk: true,
			expect: RECORD,
			expectGeneration: 1,
			...vm.host,
		});
		assert.equal(report.status, "restored");
		if (report.status !== "restored") throw new Error("unreachable");
		assert.deepEqual(report.attachedDisk, { resumesFromMemory: true });
	});

	test("a save of the attached disk names the same record, as the slot named by the image's ID", async () => {
		const vm = await vmHost();
		const restored = await restoreSnapshotInternal({
			cwd: vm.sandbox.root,
			chain: CHAIN,
			imagePath: join(vm.images, "disk-1.img"),
			attachDisk: true,
			expect: RECORD,
			expectGeneration: 1,
			...vm.host,
		});
		assert.equal(restored.status, "restored");
		writeImageBlock(join(vm.images, "disk-1.img"), BLOCK * 9, 0xc3);
		const saved = await saveSnapshotInternal({
			cwd: join(vm.slots, "disk-1.root"),
			chain: CHAIN,
			imagePath: join(vm.images, "disk-1.img"),
			turn: "turn-1",
			headMustBe: 1,
			...vm.host,
		});
		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		if (!saved.saved) throw new Error("unreachable");
		assert.equal(saved.generation, 2);
		const checkpoint = vm.helper.requests.find((request) => request.op === "checkpoint");
		assert.equal(checkpoint?.imageId, "disk-1");
	});

	test("a refusal of the attach keeps the helper's own code, beside the code Atomic maps it to", async () => {
		const vm = await vmHost();
		vm.helper.refuse("attach-disk", "other-document", "The disk belongs to another document.");
		const report = await restoreSnapshotInternal({
			cwd: vm.sandbox.root,
			chain: CHAIN,
			imagePath: join(vm.images, "disk-1.img"),
			attachDisk: true,
			expect: RECORD,
			expectGeneration: 1,
			...vm.host,
		});
		assert.equal(report.status, "conversation-only");
		if (report.status !== "conversation-only") throw new Error("unreachable");
		assert.equal(report.error?.code, "io");
		assert.equal(report.error?.helperCode, "other-document");
		assert.match(report.message, /The disk belongs to another document\./u);
	});

	test("a restore into a virtual machine's disk detaches nothing: one the helper still holds refuses it, and the image file stays as it was", async () => {
		const vm = await vmHost();
		// The disk a host kept after a failed sleep: the helper still holds it, and its image file has the machine's data.
		const image = join(vm.images, "disk-1.img");
		writeFileSync(image, "the kept disk");
		vm.helper.refuse("attach-disk", "attached", "The disk is still attached.");
		// The helper's `attached` maps to `busy`, which a restore throws for the caller to try again.
		const refused = await restoreSnapshotInternal({
			cwd: vm.sandbox.root,
			chain: CHAIN,
			imagePath: image,
			attachDisk: true,
			expect: RECORD,
			expectGeneration: 1,
			force: true,
			...vm.host,
		}).then(
			() => assert.fail("the restore went ahead"),
			(error: unknown) => error,
		);
		assert.ok(isSnapshotError(refused), String(refused));
		assert.equal(refused.code, "busy");
		assert.equal(refused.helperCode, "attached");
		assert.deepEqual(vm.helper.ops, ["image-digest", "attach-disk", "image-digest"]);
		assert.equal(readFileSync(image, "utf8"), "the kept disk");
	});

	test("when the helper's answer to attach-disk is lost, the restore keeps both images and its record, and a retry, even forced, keeps them", async () => {
		const vm = await vmHost();
		const image = join(vm.images, "disk-1.img");
		writeFileSync(image, "the previous disk");
		// The helper may have attached the restored image: its answer doesn't say.
		vm.helper.garble("attach-disk");
		// Another helper over the same images and slots, which a retry or a shell may name instead.
		const other = await startStandInMountHelper({
			root: join(vm.sandbox.root, "other-helper"),
			images: vm.images,
			slots: vm.slots,
			name: "other",
			makeSlots: false,
			onCleanup: (cleanup) => cleanups.push(cleanup),
		});
		const restore = (mountHelper = vm.helper.path) =>
			restoreSnapshotInternal({
				cwd: vm.sandbox.root,
				chain: CHAIN,
				imagePath: image,
				attachDisk: true,
				expect: RECORD,
				expectGeneration: 1,
				force: true,
				...vm.host,
				snapshots: { ...vm.host.snapshots, mountHelper },
			}).then(
				() => assert.fail("the restore went ahead"),
				(error: unknown) => error,
			);
		const lost = await restore();
		assert.ok(isSnapshotError(lost), String(lost));
		// It names what it kept, and asks for a detach before anything there is deleted.
		assert.match(lost.message, /may have attached the restored image at ".*disk-1\.img" all the same/u);
		assert.match(lost.message, /your previous image at ".*\.atomic-restore-prev-/u);
		assert.match(lost.message, /restore\.json/u);
		assert.match(
			lost.message,
			/detach it first through that same helper with `atomic snapshots host detach --image \S+ --mount-helper \S+ --mount-helper-image-dir \S+`, run where ATOMIC_SNAPSHOTS_SETTINGS_SOURCES is unset or includes flags so that helper is the one asked, and go on only once it reports the image detached or not attached/u,
		);
		assert.match(
			lost.message,
			/A memory folder a restore of that disk wrote with --memory-into stays as well: move it too, or name a new one/u,
		);
		assert.match(
			lost.message,
			/move ".*disk-1\.img" and ".*\.atomic-restore-prev-[^"]*" somewhere else to keep them, delete the record/u,
		);
		const restored = readFileSync(image);
		assert.notEqual(restored.toString("utf8"), "the previous disk", "the restored image stays at the path");
		const aside = readdirSync(vm.images).filter((name) => name.startsWith(".atomic-restore-prev-"));
		assert.equal(aside.length, 1, readdirSync(vm.images).join(", "));
		assert.equal(readFileSync(join(vm.images, aside[0]!), "utf8"), "the previous disk");
		assert.deepEqual(vm.helper.ops, ["image-digest", "attach-disk"]);

		// The retry, through the other helper, finds the interrupted restore's record and touches nothing, even forced.
		vm.helper.clear();
		const kept = await restore(other.path);
		assert.ok(isSnapshotError(kept), String(kept));
		assert.equal(kept.code, "chain-conflict");
		assert.match(
			kept.message,
			/was interrupted after it placed the image, and the mount helper may have attached it/u,
		);
		const record = /delete the record "([^"]+)"/u.exec(kept.message)?.[1];
		assert.ok(record !== undefined && existsSync(record), kept.message);
		assert.ok(readFileSync(image).equals(restored), "the restored image is still at the path");
		assert.equal(readFileSync(join(vm.images, aside[0]!), "utf8"), "the previous disk");
		assert.deepEqual(vm.helper.ops, []);
		assert.deepEqual(other.ops, []);
		// Its advice names the helper the interrupted restore went through, not the retry's.
		assert.ok(kept.message.includes(`--mount-helper ${vm.helper.path} `), kept.message);
		assert.ok(!kept.message.includes(other.path), kept.message);

		// A restore into the slot that shares the disk's record keeps them as well: it doesn't detach the disk by name.
		const slotRetry = await restoreSnapshotInternal({
			cwd: vm.sandbox.root,
			chain: CHAIN,
			imagePath: image,
			into: join(vm.slots, "disk-1.root"),
			expect: RECORD,
			expectGeneration: 1,
			force: true,
			...vm.host,
		}).then(
			() => assert.fail("the restore went ahead"),
			(error: unknown) => error,
		);
		assert.ok(isSnapshotError(slotRetry), String(slotRetry));
		assert.match(slotRetry.message, /was interrupted after it placed the image/u);
		assert.ok(readFileSync(image).equals(restored), "the restored image is still at the path");
		assert.deepEqual(vm.helper.ops, []);

		// The advice works. The detach it names goes to the helper the restore went through, even run from elsewhere where
		// the default helper is the other one.
		const command = /`(atomic snapshots host detach [^`]+)`/u.exec(kept.message)?.[1];
		assert.ok(command !== undefined, kept.message);
		const elsewhere = join(vm.sandbox.root, "elsewhere");
		mkdirSync(elsewhere);
		const lines: string[] = [];
		const detached = await runSnapshotsCommand(shellWords(command).slice(2), {
			cwd: elsewhere,
			agentDir: vm.sandbox.agentDir,
			env: {
				ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags",
				ATOMIC_SNAPSHOTS_MOUNT_HELPER: other.path,
				ATOMIC_SNAPSHOTS_MOUNT_HELPER_IMAGE_DIR: vm.images,
			},
			stdout: (line) => lines.push(line),
			stderr: (line) => lines.push(line),
		});
		assert.equal(detached, 0, lines.join("\n"));
		assert.deepEqual(
			vm.helper.requests.filter((request) => request.op === "detach"),
			[{ op: "detach", imageId: "disk-1" }],
		);
		assert.deepEqual(other.ops, []);
		vm.helper.clear();

		// A record that doesn't name its helper gets no ready-made command: the host has to find that helper.
		const { mountHelper: _recorded, ...unnamed } = JSON.parse(readFileSync(record!, "utf8")) as Record<
			string,
			unknown
		>;
		assert.ok(_recorded !== undefined, "the record names the helper the restore went through");
		writeFileSync(record!, JSON.stringify(unnamed));
		const noRoute = await restore(other.path);
		assert.ok(isSnapshotError(noRoute), String(noRoute));
		assert.match(
			noRoute.message,
			/Atomic has no record of the mount helper the restore that placed it went through/u,
		);
		assert.doesNotMatch(noRoute.message, /--mount-helper \//u);
		assert.doesNotMatch(noRoute.message, /`atomic snapshots host detach --image/u);
		assert.match(noRoute.message, /where ATOMIC_SNAPSHOTS_SETTINGS_SOURCES is unset or includes flags/u);
		assert.deepEqual(other.ops, []);

		// With both images moved aside to keep them and the record deleted, the restore builds the generation again.
		const keptCopies = join(vm.sandbox.root, "kept-images");
		mkdirSync(keptCopies);
		renameSync(image, join(keptCopies, "restored.img"));
		renameSync(join(vm.images, aside[0]!), join(keptCopies, "previous.img"));
		rmSync(record!);
		vm.helper.answerNormally("attach-disk");
		const settled = await restoreSnapshotInternal({
			cwd: vm.sandbox.root,
			chain: CHAIN,
			imagePath: image,
			attachDisk: true,
			expect: RECORD,
			expectGeneration: 1,
			force: true,
			...vm.host,
		});
		assert.equal(settled.status, "restored", settled.status === "conversation-only" ? settled.message : "");
		assert.deepEqual(vm.helper.ops, ["image-digest", "attach-disk"]);
		assert.ok(readFileSync(join(keptCopies, "restored.img")).equals(restored));
		assert.equal(readFileSync(join(keptCopies, "previous.img"), "utf8"), "the previous disk");
	});

	test('the advice names the helper as the restore reached it, through a symbolic link and ".." as given', async () => {
		const vm = await vmHost();
		// "wrong/hop/.." goes back through the link to the sandbox, where the helper listens; dropping "hop/.." by hand
		// would name "wrong/helper.sock", where another helper listens.
		const nested = join(vm.sandbox.root, "nested");
		const wrong = join(vm.sandbox.root, "wrong");
		mkdirSync(nested);
		mkdirSync(wrong);
		symlinkSync(nested, join(wrong, "hop"));
		const decoy = await startStandInMountHelper({
			root: wrong,
			images: vm.images,
			slots: vm.slots,
			makeSlots: false,
			onCleanup: (cleanup) => cleanups.push(cleanup),
		});
		const named = `${wrong}/hop/../helper.sock`;
		assert.equal(vm.helper.path, join(vm.sandbox.root, "helper.sock"));
		vm.helper.garble("attach-disk");
		const lost = await restoreSnapshotInternal({
			cwd: vm.sandbox.root,
			chain: CHAIN,
			imagePath: join(vm.images, "disk-1.img"),
			attachDisk: true,
			expect: RECORD,
			expectGeneration: 1,
			...vm.host,
			snapshots: { ...vm.host.snapshots, mountHelper: named },
		}).then(
			() => assert.fail("the restore went ahead"),
			(error: unknown) => error,
		);
		assert.ok(isSnapshotError(lost), String(lost));
		assert.deepEqual(vm.helper.ops, ["image-digest", "attach-disk"]);
		assert.deepEqual(decoy.ops, []);
		const command = /`(atomic snapshots host detach [^`]+)`/u.exec(lost.message)?.[1];
		assert.ok(command?.includes(`--mount-helper ${named} `), lost.message);
		const lines: string[] = [];
		const code = await runSnapshotsCommand(shellWords(command!).slice(2), {
			cwd: vm.sandbox.root,
			agentDir: vm.sandbox.agentDir,
			env: { ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags" },
			stdout: (line) => lines.push(line),
			stderr: (line) => lines.push(line),
		});
		assert.equal(code, 0, lines.join("\n"));
		assert.deepEqual(vm.helper.ops, ["image-digest", "attach-disk", "detach"]);
		assert.deepEqual(decoy.ops, []);
	});

	test("when the helper's answer to a slot's attach is lost, the advice is a slot's: it never mentions --attach-disk or a disk", async () => {
		const vm = await vmHost();
		vm.helper.garble("attach");
		const lost = await restoreSnapshotInternal({
			cwd: vm.sandbox.root,
			chain: CHAIN,
			imagePath: join(vm.images, "disk-1.img"),
			into: join(vm.slots, "disk-1.root"),
			expect: RECORD,
			expectGeneration: 1,
			...vm.host,
		}).then(
			() => assert.fail("the restore went ahead"),
			(error: unknown) => error,
		);
		assert.ok(isSnapshotError(lost), String(lost));
		assert.match(lost.message, /may have mounted the restored image at ".*disk-1\.img" all the same/u);
		assert.match(lost.message, /whether it holds that image/u);
		assert.doesNotMatch(lost.message, /--attach-disk|that disk/u);
		assert.deepEqual(vm.helper.ops, ["detach", "image-digest", "attach"]);
	});

	test("a disk restore over a slot's interrupted restore of the same image detaches nothing, even forced", async () => {
		const vm = await vmHost();
		const image = join(vm.images, "disk-1.img");
		writeFileSync(image, "the previous disk");
		// A slot restore whose attach answer is lost: it placed the image, and its record says nothing of a disk.
		vm.helper.garble("attach");
		const slot = await restoreSnapshotInternal({
			cwd: vm.sandbox.root,
			chain: CHAIN,
			imagePath: image,
			into: join(vm.slots, "disk-1.root"),
			expect: RECORD,
			expectGeneration: 1,
			force: true,
			...vm.host,
		}).then(
			() => assert.fail("the restore went ahead"),
			(error: unknown) => error,
		);
		assert.ok(isSnapshotError(slot), String(slot));
		const placed = readFileSync(image);
		vm.helper.answerNormally("attach");
		vm.helper.clear();
		const disk = await restoreSnapshotInternal({
			cwd: vm.sandbox.root,
			chain: CHAIN,
			imagePath: image,
			attachDisk: true,
			expect: RECORD,
			expectGeneration: 1,
			force: true,
			...vm.host,
		}).then(
			() => assert.fail("the restore went ahead"),
			(error: unknown) => error,
		);
		assert.ok(isSnapshotError(disk), String(disk));
		assert.equal(disk.code, "chain-conflict");
		assert.deepEqual(vm.helper.ops, []);
		assert.ok(readFileSync(image).equals(placed), "the image the slot restore placed is still at the path");
	});

	test("a disk restore interrupted before it moved anything leaves nothing to settle: the retry restores", async () => {
		const vm = await vmHost();
		const image = join(vm.images, "disk-1.img");
		writeFileSync(image, "the previous disk");
		const restore = (onAfterMarkerWritten?: () => void) =>
			restoreSnapshotInternal({
				cwd: vm.sandbox.root,
				chain: CHAIN,
				imagePath: image,
				attachDisk: true,
				expect: RECORD,
				expectGeneration: 1,
				force: true,
				...(onAfterMarkerWritten !== undefined ? { onAfterMarkerWritten } : {}),
				...vm.host,
			});
		// As a restore killed right after it recorded what it was about to do.
		const interrupted = await restore(() => {
			throw new Error("killed");
		}).then(
			(report) =>
				report.status === "conversation-only" ? report.message : `the restore went ahead: ${report.status}`,
			(error: unknown) => String(error),
		);
		assert.match(interrupted, /killed/u);
		assert.equal(readFileSync(image, "utf8"), "the previous disk");
		assert.deepEqual(vm.helper.ops, []);

		const retried = await restore();
		assert.equal(retried.status, "restored", retried.status === "conversation-only" ? retried.message : "");
		assert.deepEqual(vm.helper.ops, ["image-digest", "attach-disk"]);
	});

	test("a refused attach of a slot sends the helper no detach after it; the detach before the swap stays", async () => {
		const vm = await vmHost();
		vm.helper.refuse("attach", "attached", "The slot is still attached.");
		const refused = await restoreSnapshotInternal({
			cwd: vm.sandbox.root,
			chain: CHAIN,
			imagePath: join(vm.images, "disk-1.img"),
			into: join(vm.slots, "disk-1.root"),
			expect: RECORD,
			expectGeneration: 1,
			...vm.host,
		}).then(
			() => assert.fail("the restore went ahead"),
			(error: unknown) => error,
		);
		assert.ok(isSnapshotError(refused), String(refused));
		assert.equal(refused.helperCode, "attached");
		assert.deepEqual(vm.helper.ops, ["detach", "image-digest", "attach", "image-digest"]);
	});

	test("a refusal of a save's checkpoint keeps the helper's own code, beside the code Atomic maps it to", async () => {
		const vm = await vmHost();
		const restored = await restoreSnapshotInternal({
			cwd: vm.sandbox.root,
			chain: CHAIN,
			imagePath: join(vm.images, "disk-1.img"),
			attachDisk: true,
			expect: RECORD,
			expectGeneration: 1,
			...vm.host,
		});
		assert.equal(restored.status, "restored");
		writeImageBlock(join(vm.images, "disk-1.img"), BLOCK * 9, 0xc3);
		vm.helper.refuse("checkpoint", "save-too-large", "The save is over the document's limit.");
		const saved = await saveSnapshotInternal({
			cwd: join(vm.slots, "disk-1.root"),
			chain: CHAIN,
			imagePath: join(vm.images, "disk-1.img"),
			turn: "turn-1",
			headMustBe: 1,
			...vm.host,
		});
		assert.equal(saved.saved, false);
		if (saved.saved) throw new Error("unreachable");
		assert.equal(saved.error.code, "io");
		assert.equal(saved.error.helperCode, "save-too-large");
		assert.equal(saved.error.toJSON().helperCode, "save-too-large");
	});

	for (const refusal of [
		{
			name: "without the host's record",
			options: { expect: undefined },
			why: /attaches a virtual machine's disk only against the host's record/u,
		},
		{ name: "with a worktree folder", options: { withInto: true }, why: /leave out --into/u },
		{ name: "without the disk's image", options: { imagePath: undefined }, why: /Name the disk with --image/u },
	] as const) {
		test(`refuses ${refusal.name}, asking the helper for nothing`, async () => {
			const vm = await vmHost();
			const report = await restoreSnapshotInternal({
				cwd: vm.sandbox.root,
				chain: CHAIN,
				imagePath: join(vm.images, "disk-1.img"),
				attachDisk: true,
				expect: RECORD,
				expectGeneration: 1,
				...vm.host,
				...("expect" in refusal.options ? { expect: undefined } : {}),
				...("imagePath" in refusal.options ? { imagePath: undefined } : {}),
				...("withInto" in refusal.options ? { into: join(vm.slots, "disk-1.root") } : {}),
			});
			assert.equal(report.status, "conversation-only");
			if (report.status !== "conversation-only") throw new Error("unreachable");
			assert.equal(report.error?.code, "invalid-setting");
			assert.match(report.message, refusal.why);
			assert.ok(!vm.helper.ops.includes("attach-disk"), vm.helper.ops.join(", "));
		});
	}

	test("refuses without the helper's slots folder, where Atomic keeps its record of the disk", async () => {
		const vm = await vmHost({ slots: false });
		const report = await restoreSnapshotInternal({
			cwd: vm.sandbox.root,
			chain: CHAIN,
			imagePath: join(vm.images, "disk-1.img"),
			attachDisk: true,
			expect: RECORD,
			expectGeneration: 1,
			...vm.host,
		});
		assert.equal(report.status, "conversation-only");
		if (report.status !== "conversation-only") throw new Error("unreachable");
		assert.match(report.message, /set --mount-helper-slot-dir/u);
		assert.deepEqual(vm.helper.ops, []);
	});
});

/** Every file under `dir` whose bytes include `text`. */
function filesHolding(dir: string, text: string): string[] {
	return readdirSync(dir, { recursive: true, encoding: "utf8" })
		.map((name) => join(dir, name))
		.filter((path) => statSync(path).isFile() && readFileSync(path, "utf8").includes(text));
}

describe.skipIf(process.platform === "win32")("the token of a virtual machine's disk the helper attached", () => {
	/** Runs `atomic snapshots host detach --image <image>` with the host's helper settings in the environment. */
	async function hostDetach(vm: Awaited<ReturnType<typeof vmHost>>, image: string, mountHelper = vm.helper.path) {
		const lines: string[] = [];
		const code = await runSnapshotsCommand(["host", "detach", "--image", image], {
			cwd: vm.sandbox.root,
			agentDir: vm.sandbox.agentDir,
			env: {
				ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags",
				ATOMIC_SNAPSHOTS_IMAGE_DIR: vm.host.snapshots.imageDir,
				ATOMIC_SNAPSHOTS_MOUNT_HELPER: mountHelper,
				ATOMIC_SNAPSHOTS_MOUNT_HELPER_IMAGE_DIR: vm.images,
			},
			stdout: (line) => lines.push(line),
			stderr: (line) => lines.push(line),
		});
		return { code, out: lines.join("\n") };
	}

	async function attachDisk(vm: Awaited<ReturnType<typeof vmHost>>, image: string, force = false) {
		return await restoreSnapshotInternal({
			cwd: vm.sandbox.root,
			chain: CHAIN,
			imagePath: image,
			attachDisk: true,
			expect: RECORD,
			expectGeneration: 1,
			force,
			...vm.host,
		});
	}

	test("stays in Atomic's private record, never in the report, and host detach sends it, then forgets it", async () => {
		const vm = await vmHost();
		const image = join(vm.images, "disk-1.img");
		const report = await attachDisk(vm, image);
		assert.equal(report.status, "restored", report.status === "conversation-only" ? report.message : "");

		vm.helper.clear();
		const detached = await hostDetach(vm, image);
		assert.equal(detached.code, 0, detached.out);
		const [request] = vm.helper.requests;
		assert.equal(request?.op, "detach");
		assert.equal(request?.imageId, "disk-1");
		const token = request?.attachment;
		assert.ok(typeof token === "string" && /^[0-9a-f]{32}$/u.test(token), JSON.stringify(request));
		// The helper took it: it was the token of the attach that holds the disk. Nothing printed it.
		assert.doesNotMatch(JSON.stringify(report), new RegExp(token, "u"));
		assert.doesNotMatch(detached.out, new RegExp(token, "u"));
		assert.deepEqual(filesHolding(vm.host.snapshots.imageDir, token), [], "the record goes with the disk");

		// The disk is gone, and so is the record: a second detach has nothing to send and nothing to detach.
		vm.helper.clear();
		const again = await hostDetach(vm, image);
		assert.equal(again.code, 0, again.out);
		assert.match(again.out, /was not attached; nothing to detach/u);
		assert.deepEqual(vm.helper.requests, [{ op: "detach", imageId: "disk-1" }]);
	});

	test("is kept where only this user can read it", async () => {
		const vm = await vmHost();
		const image = join(vm.images, "disk-1.img");
		assert.equal((await attachDisk(vm, image)).status, "restored");
		const records = readdirSync(vm.host.snapshots.imageDir, { recursive: true, encoding: "utf8" })
			.map((name) => join(vm.host.snapshots.imageDir, name))
			.filter((path) => statSync(path).isFile() && /"attachment": "[0-9a-f]{32}"/u.test(readFileSync(path, "utf8")));
		assert.equal(records.length, 1, records.join(", "));
		assert.equal(statSync(records[0]!).mode & 0o077, 0);
		assert.equal(statSync(dirname(records[0]!)).mode & 0o077, 0);
	});

	test("is sent only to the helper that gave it: host detach through another refuses and asks nobody", async () => {
		const vm = await vmHost();
		const image = join(vm.images, "disk-1.img");
		assert.equal((await attachDisk(vm, image)).status, "restored");
		const other = await startStandInMountHelper({
			root: join(vm.sandbox.root, "other-helper"),
			images: vm.images,
			slots: vm.slots,
			name: "other",
			makeSlots: false,
			onCleanup: (cleanup) => cleanups.push(cleanup),
		});
		vm.helper.clear();
		const refused = await hostDetach(vm, image, other.path);
		assert.equal(refused.code, 1);
		assert.match(refused.out, /only that helper can detach it\. Run the detach with --mount-helper /u);
		assert.ok(refused.out.includes(vm.helper.path), refused.out);
		assert.deepEqual(other.ops, []);
		assert.deepEqual(vm.helper.ops, []);
	});

	test("is never sent for another disk: a record that names another image refuses host detach, which asks nobody", async () => {
		const vm = await vmHost();
		assert.equal((await attachDisk(vm, join(vm.images, "disk-1.img"))).status, "restored");
		// disk-1's record, copied into disk-2's state folder.
		const from = join(diskStateDir(vm.host.snapshots.imageDir, "disk-1"), DISK_ATTACHMENT_FILENAME);
		const to = diskStateDir(vm.host.snapshots.imageDir, "disk-2");
		mkdirSync(to, { mode: 0o700 });
		copyFileSync(from, join(to, DISK_ATTACHMENT_FILENAME));
		chmodSync(join(to, DISK_ATTACHMENT_FILENAME), 0o600);
		vm.helper.clear();
		const refused = await hostDetach(vm, join(vm.images, "disk-2.img"));
		assert.equal(refused.code, 1);
		assert.match(refused.out, /names the image ID "disk-1", not "disk-2", so Atomic sends no token for it/u);
		assert.deepEqual(vm.helper.ops, []);
	});

	test("isn't read or forgotten by host detach while a restore of that disk holds it", async () => {
		const vm = await vmHost();
		const image = join(vm.images, "disk-1.img");
		assert.equal((await attachDisk(vm, image)).status, "restored");
		const held = await lockWorktree(image, diskStateDir(vm.host.snapshots.imageDir, "disk-1"), "restore");
		cleanups.push(() => held.release());
		vm.helper.clear();
		const busy = await hostDetach(vm, image);
		assert.equal(busy.code, 1);
		assert.match(busy.out, /Another restore of the worktree at .* is running/u);
		assert.deepEqual(vm.helper.ops, []);
	});

	test("isn't echoed back in a refusal: the helper's message and code lose it", async () => {
		const vm = await vmHost();
		const image = join(vm.images, "disk-1.img");
		assert.equal((await attachDisk(vm, image)).status, "restored");
		vm.helper.refuse("detach", "{attachment}", "The disk is held, by {attachment}.");
		vm.helper.clear();
		const refused = await hostDetach(vm, image);
		const token = vm.helper.requests[0]?.attachment;
		assert.match(String(token), /^[0-9a-f]{32}$/u);
		assert.equal(refused.code, 1);
		assert.ok(!refused.out.includes(String(token)), refused.out);
		assert.match(
			refused.out,
			/What the helper sent back isn't shown, since the request carried the disk's attachment token/u,
		);

		// Nor in a code that only contains it.
		vm.helper.refuse("detach", "detail-{attachment}", "held");
		vm.helper.clear();
		const prefixed = await hostDetach(vm, image);
		assert.equal(prefixed.code, 1);
		assert.ok(!prefixed.out.includes(String(vm.helper.requests[0]?.attachment)), prefixed.out);
	});

	test("without Atomic's record, host detach says it holds no token, and the helper keeps the disk", async () => {
		const vm = await vmHost();
		const image = join(vm.images, "disk-1.img");
		assert.equal((await attachDisk(vm, image)).status, "restored");
		const records = readdirSync(vm.host.snapshots.imageDir, { recursive: true, encoding: "utf8" })
			.map((name) => join(vm.host.snapshots.imageDir, name))
			.filter((path) => statSync(path).isFile() && /"attachment"/u.test(readFileSync(path, "utf8")));
		assert.equal(records.length, 1);
		rmSync(records[0]!);
		vm.helper.clear();
		const refused = await hostDetach(vm, image);
		assert.equal(refused.code, 1);
		assert.match(refused.out, /Atomic holds no record of attaching it here, so it has no token to send/u);
		assert.deepEqual(vm.helper.requests, [{ op: "detach", imageId: "disk-1" }]);
	});

	test("that Atomic can't keep makes the restore detach the disk again and go back to the previous image", async () => {
		const vm = await vmHost();
		const image = join(vm.images, "disk-1.img");
		writeFileSync(image, "the previous disk");
		// Something stands where the record goes, so the token can't be kept.
		const recordAt = join(diskStateDir(vm.host.snapshots.imageDir, "disk-1"), DISK_ATTACHMENT_FILENAME);
		mkdirSync(recordAt, { recursive: true });
		const refused = await attachDisk(vm, image, true).then(
			(report) => report,
			(error: unknown) => error,
		);
		const message = isSnapshotError(refused) ? refused.message : JSON.stringify(refused);
		assert.match(message, /so it detached the disk again/u);
		// The detach carries the token of that attach, and the helper took it. No copy of the token is left behind.
		assert.deepEqual(vm.helper.ops, ["image-digest", "attach-disk", "detach", "image-digest"]);
		const token = String(vm.helper.requests.find((request) => request.op === "detach")?.attachment);
		assert.match(token, /^[0-9a-f]{32}$/u);
		assert.deepEqual(filesHolding(vm.host.snapshots.imageDir, token), []);
		assert.equal(readFileSync(image, "utf8"), "the previous disk");
	});

	test("goes back with the restore's own detach of a disk it attached, and is forgotten after", async () => {
		const vm = await vmHost();
		const image = join(vm.images, "disk-1.img");
		writeFileSync(image, "a disk");
		const kept = new Map<string, string>();
		const controller = createSocketMountController(
			vm.helper.path,
			{ imageDir: vm.images, slotDir: vm.slots },
			{
				attachDisk: () => {},
				diskAttachments: {
					keep: async (imageId, attachment) => {
						kept.set(imageId, attachment);
					},
					find: async (imageId) => kept.get(imageId),
					forget: async (imageId) => {
						kept.delete(imageId);
					},
				},
			},
		);
		const mountPoint = join(vm.slots, "disk-1.root");
		await controller.mount({ imagePath: image, mountPoint, format: "xfs-raw", expect: RECORD, generation: 1 });
		const token = kept.get("disk-1");
		assert.match(String(token), /^[0-9a-f]{32}$/u);
		await controller.unmount({ imagePath: image, mountPoint, format: "xfs-raw" });
		assert.deepEqual(vm.helper.requests.at(-1), { op: "detach", imageId: "disk-1", attachment: token });
		assert.equal(kept.size, 0);
	});

	test("that can't be kept is still sent back with a detach when the restore was stopped meanwhile", async () => {
		const vm = await vmHost();
		const image = join(vm.images, "disk-1.img");
		writeFileSync(image, "a disk");
		const stop = new AbortController();
		const controller = createSocketMountController(
			vm.helper.path,
			{ imageDir: vm.images, slotDir: vm.slots },
			{
				attachDisk: () => {},
				diskAttachments: {
					keep: async () => {
						stop.abort(new Error("stopped"));
						throw new Error("no room for the record");
					},
					find: async () => undefined,
					forget: async () => {},
				},
			},
		);
		const mountPoint = join(vm.slots, "disk-1.root");
		await assert.rejects(
			controller.mount({
				imagePath: image,
				mountPoint,
				format: "xfs-raw",
				expect: RECORD,
				generation: 1,
				signal: stop.signal,
			}),
			(error: unknown) => isSnapshotError(error) && /so it detached the disk again/u.test(error.message),
		);
		assert.deepEqual(vm.helper.ops, ["attach-disk", "detach"]);
		assert.match(String(vm.helper.requests[1]?.attachment), /^[0-9a-f]{32}$/u);
	});

	test("isn't asked of a helper that gives none: the restore keeps no record, and host detach names the image alone", async () => {
		const vm = await vmHost({ legacyDisks: true });
		const image = join(vm.images, "disk-1.img");
		assert.equal((await attachDisk(vm, image)).status, "restored");
		assert.deepEqual(filesHolding(vm.host.snapshots.imageDir, '"attachment"'), []);
		vm.helper.clear();
		const detached = await hostDetach(vm, image);
		assert.equal(detached.code, 0, detached.out);
		assert.deepEqual(vm.helper.requests, [{ op: "detach", imageId: "disk-1" }]);
	});
});
