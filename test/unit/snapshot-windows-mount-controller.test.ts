import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import {
	assignWorktreeImageIdentity,
	attachImageReadOnly,
	detachLeftoverReadOnlyCopy,
	diskpartCanName,
	KEPT_STAGE_PREFIX,
	NewImageLeftAttached,
	readWindowsAttachment,
	windowsUnnamedHolderRetryWait,
	windowsUnnamedHolderTryFits,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.ts";
import {
	createDefaultMountController,
	isSnapshotError,
	isUnnamedHolderRefusal,
	type SnapshotMountController,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	readVhdxIdentity,
	setVhdxIdentity,
	type VhdxIdentity,
} from "../../packages/coding-agent/src/core/snapshots/vhdx-identity.js";
import { markVhdxLogPending, writeVhdxFixture } from "../helpers/vhdx-fixture.ts";
import {
	createWindowsStorageStandIn,
	imageDisk,
	installPowerShellShim,
	pwshExecutable,
	type WindowsStorageModel,
	type WindowsStorageStandIn,
} from "../helpers/windows-storage-stand-in.ts";

/**
 * A late timer: while `lateByMs` is set, the next wait doesn't sleep but moves the clock `performance.now()` reads ahead
 * by what it asked for plus `lateByMs`, as a timer that wakes that much late does. Every other wait sleeps as usual.
 */
const lateTimer = vi.hoisted(() => ({
	lateByMs: 0,
	clockAheadMs: 0,
	spacedWaits: [] as number[],
	/** Runs during a wait between two diskpart scripts, as what another program does meanwhile. */
	duringSpacedWait: undefined as (() => void) | undefined,
}));

vi.mock("@bastani/atomic-timers", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@bastani/atomic-timers")>();
	return {
		...actual,
		sleepFor: async (delayMs: number, options?: { readonly signal?: AbortSignal }) => {
			// The wait between two diskpart scripts (15 s) is noted and passes at once.
			if (delayMs >= 15_000) {
				lateTimer.spacedWaits.push(delayMs);
				lateTimer.duringSpacedWait?.();
				lateTimer.duringSpacedWait = undefined;
				options?.signal?.throwIfAborted();
				return;
			}
			if (lateTimer.lateByMs === 0) return await actual.sleepFor(delayMs, options);
			lateTimer.clockAheadMs += delayMs + lateTimer.lateByMs;
			lateTimer.lateByMs = 0;
		},
	};
});

// The built-in Windows controller runs here as it runs on Windows, except that `powershell.exe` is PowerShell 7 with a
// stand-in for the storage commands (see the helper). Windows itself runs the elevated tests in
// snapshot-platform-images.test.ts. The stand-in behaves the same on every system, so Linux alone runs it.
function controllerTest(title: string, body: () => void): void {
	if (process.platform === "win32") {
		describe.skip(
			`${title} (skipped on Windows, where the elevated tests in snapshot-platform-images run the controller)`,
			body,
		);
	} else if (process.platform === "darwin") {
		describe.skip(`${title} (skipped on macOS: Linux runs the same controller against the same stand-in)`, body);
	} else if (pwshExecutable === undefined) {
		describe.skip(`${title} (skipped: PowerShell 7, pwsh, isn't on PATH)`, body);
	} else {
		describe(title, body);
	}
}

const VOLUME = "\\\\?\\Volume{11111111-aaaa-bbbb-cccc-000000000001}\\";
const OTHER_VOLUME = "\\\\?\\Volume{22222222-aaaa-bbbb-cccc-000000000002}\\";
const BASIC_DATA_TYPE = "ebd0a0a2-b9e5-4433-87c0-68b6b72699c7";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

interface World {
	readonly dir: string;
	/** A VHDX file with a GPT disk, as Windows' diskpart makes them, carrying the fixture's own identity. */
	readonly image: string;
	/** An empty folder to mount at. */
	readonly mountPoint: string;
	readonly standIn: WindowsStorageStandIn;
	readonly controller: SnapshotMountController;
}

function world(): World {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "atomic-win-controller-")));
	const cwd = process.cwd();
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	cleanups.push(() => process.chdir(cwd));
	mkdirSync(join(dir, "images"));
	const image = writeVhdxFixture(join(dir, "images", "wt.vhdx"));
	const mountPoint = join(dir, "repo");
	mkdirSync(mountPoint);
	const standIn = createWindowsStorageStandIn();
	cleanups.push(() => standIn.dispose());
	cleanups.push(installPowerShellShim(standIn));
	return { dir, image, mountPoint, standIn, controller: createDefaultMountController("win32") };
}

/**
 * Makes `w.mountPoint` a link to another folder. On Windows a folder with a volume mounted at it is a reparse point, and
 * the controller asks Windows' storage what is mounted at a folder only then; a link is a reparse point here too.
 */
function asMountedFolder(w: World): void {
	rmSync(w.mountPoint, { recursive: true });
	mkdirSync(join(w.dir, "volume"));
	symlinkSync(join(w.dir, "volume"), w.mountPoint, "dir");
}

function dataGuid(identity: VhdxIdentity): string {
	const data = identity.partitions.find((p) => p.typeGuid === BASIC_DATA_TYPE);
	assert.ok(data, "the fixture has a basic data partition");
	return `{${data.uniqueGuid}}`;
}

/**
 * Windows knows `image` as disk 3, whose data partition has the GUID `partitionGuid` (what Windows reads from the file
 * when it attaches it). Attached when `folder` is given, with its data partition shown at that folder.
 */
function knowImage(
	model: WindowsStorageModel,
	image: string,
	partitionGuid: string,
	options: { readonly attached?: boolean; readonly folder?: string } = {},
): void {
	model.images[image] = 3;
	const disk = imageDisk(3, image, partitionGuid, VOLUME);
	const data = disk.partitions[1];
	if (options.folder !== undefined && data) data.AccessPaths.push(`${options.folder}\\`);
	model.disks.push(disk);
	if (options.attached || options.folder !== undefined) model.attached.push(image);
}

function sha256(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Another VHDX like `world().image`, given chain `chain`'s identity the way Atomic gives it before attaching. */
async function identityOfChain(w: World, chain: string): Promise<VhdxIdentity> {
	const reference = writeVhdxFixture(join(w.dir, `reference-${chain}.vhdx`));
	await assignWorktreeImageIdentity({ imagePath: reference, format: "vhdx-ntfs", chain });
	return readVhdxIdentity(reference);
}

const PENDING_LOG = "12345678-9abc-4def-8123-456789abcdef";

/**
 * Leaves `w.image` as a power cut leaves an attached worktree image: carrying chain `chain-b`'s identity, its headers
 * naming a log that wasn't written back, and Windows refusing to describe or attach it ("Access is denied") until the
 * log is played back. diskpart's attach and detach leave `played-back.vhdx` in its place (the same image with its log
 * written in), unless `playsBack` is false.
 */
async function pendingLogImage(w: World, options: { readonly playsBack?: boolean } = {}): Promise<void> {
	await assignWorktreeImageIdentity({ imagePath: w.image, format: "vhdx-ntfs", chain: "chain-b" });
	const own = await readVhdxIdentity(w.image);
	const playedBack = join(w.dir, "played-back.vhdx");
	copyFileSync(w.image, playedBack);
	markVhdxLogPending(w.image, PENDING_LOG);
	w.standIn.update((model) => {
		knowImage(model, w.image, dataGuid(own));
		model.deniedUntilPlayedBack = [w.image];
		if (options.playsBack !== false) model.diskpartWrites[w.image] = playedBack;
	});
}

function folderPaths(w: World): string[] {
	return w.standIn.read().disks.find((d) => d.Number === 3)?.partitions[1]?.AccessPaths ?? [];
}

function powershellRuns(w: World): number {
	return w.standIn.callsTo("powershell.exe").length;
}

/**
 * How many runs of one kind of script there were, by the helper class each loads: `AtomicWorktreeVolume` for a
 * detach, `AtomicMountPoint` for preparing, attaching at or checking a folder.
 */
function scriptsRun(w: World, helperClass: string): number {
	return w.standIn.callsTo("Add-Type").filter(([loaded]) => loaded === helperClass).length;
}

/**
 * Windows' process table with this process started by `chain`, nearest first: each `[pid, start]` started the one
 * before it. Starts are 100-ns ticks; this process started last.
 */
function startedBy(model: WindowsStorageModel, chain: readonly (readonly [number, string])[]): void {
	const rows: [number, string][] = [
		[process.pid, "134000000000002000"],
		...chain.map(([pid, start]) => [pid, start] as [number, string]),
	];
	model.processes = rows.map(([pid, start], i) => ({
		ProcessId: pid,
		Name: i === 0 ? "node.exe" : `p${pid}.exe`,
		ExecutablePath: `C:\\Windows\\p${pid}.exe`,
		ParentProcessId: rows[i + 1]?.[0] ?? 4,
		CreationDate: start,
	}));
}

async function rejection(promise: Promise<unknown>): Promise<Error & { code?: string; retryable?: boolean }> {
	try {
		await promise;
	} catch (error) {
		assert.ok(error instanceof Error, String(error));
		return error;
	}
	assert.fail("expected a rejection");
}

controllerTest("mounting a worktree image with the built-in Windows controller", () => {
	test("gives a detached image from another chain its own chain's identity before Windows attaches it", async () => {
		const w = world();
		const want = await identityOfChain(w, "chain-b");
		assert.notDeepEqual(await readVhdxIdentity(w.image), want);
		w.standIn.update((model) => knowImage(model, w.image, dataGuid(want)));

		await w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs", chain: "chain-b" });

		assert.deepEqual(await readVhdxIdentity(w.image), want);
		assert.deepEqual(w.standIn.read().attached, [w.image]);
		assert.deepEqual(folderPaths(w), [VOLUME, `${w.mountPoint}\\`]);
	});

	for (const differs of ["disk GUID", "virtual disk ID", "data partition GUID"] as const) {
		test(`an image whose ${differs} alone is another chain's gets its own chain's identity`, async () => {
			const w = world();
			const want = await identityOfChain(w, "chain-b");
			const fixture = await readVhdxIdentity(w.image);
			await setVhdxIdentity(w.image, {
				diskGuid: differs === "disk GUID" ? fixture.diskGuid : want.diskGuid,
				virtualDiskId: differs === "virtual disk ID" ? fixture.virtualDiskId : want.virtualDiskId,
				partitionGuid: (index) => {
					const partition = want.partitions.find((p) => p.index === index);
					assert.ok(partition);
					if (differs !== "data partition GUID" || partition.typeGuid !== BASIC_DATA_TYPE)
						return partition.uniqueGuid;
					const own = fixture.partitions.find((p) => p.index === index);
					assert.ok(own);
					return own.uniqueGuid;
				},
			});
			assert.notDeepEqual(await readVhdxIdentity(w.image), want);
			w.standIn.update((model) => knowImage(model, w.image, dataGuid(want)));

			await w.controller.mount({
				imagePath: w.image,
				mountPoint: w.mountPoint,
				format: "vhdx-ntfs",
				chain: "chain-b",
			});

			assert.deepEqual(await readVhdxIdentity(w.image), want);
		});
	}

	test("plays back the log a power cut left in an image before attaching it, then mounts it", async () => {
		const w = world();
		await pendingLogImage(w);

		await w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs", chain: "chain-b" });

		assert.deepEqual(w.standIn.callsTo("diskpart.exe"), [
			[`select vdisk file="${w.image}" | attach vdisk | detach vdisk`],
		]);
		const order = w.standIn
			.calls()
			.map((call) => call[0])
			.filter((name) => ["Get-DiskImage", "Open-Exclusive", "diskpart.exe", "Mount-DiskImage"].includes(name));
		assert.deepEqual(
			order.slice(0, 4),
			["Get-DiskImage", "Open-Exclusive", "diskpart.exe", "Get-DiskImage"],
			"Windows refuses to describe it, its file opens for Atomic alone, and Windows says it is detached after",
		);
		assert.ok(order.indexOf("Mount-DiskImage") > order.indexOf("diskpart.exe"), "played back before it is attached");
		assert.deepEqual(folderPaths(w), [VOLUME, `${w.mountPoint}\\`]);
	});

	test("refuses, saying how to play the log back by hand, when the log is still there after diskpart", async () => {
		const w = world();
		await pendingLogImage(w, { playsBack: false });
		w.standIn.update((model) => {
			model.diskpartOutput = "Virtual Disk Service error: Access is denied.";
		});

		const error = await rejection(
			w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs", chain: "chain-b" }),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "io", "not a missing privilege: the shell is elevated");
		assert.match(error.message, /has an unfinished log from a shutdown that didn't detach it cleanly/u);
		assert.match(
			error.message,
			/its log is still there after diskpart \(Virtual Disk Service error: Access is denied\.\)/u,
		);
		assert.ok(
			error.message.includes(
				`run \`diskpart\` and enter \`select vdisk file="${w.image}"\`, then \`attach vdisk\`, then \`detach vdisk\`, then run \`atomic snapshots restore --chain chain-b --into `,
			),
			error.message,
		);
		assert.deepEqual(w.standIn.callsTo("Mount-DiskImage"), [], "Windows is never asked to attach it");
	});

	test("names the restore without a chain when the caller names none", async () => {
		const w = world();
		await pendingLogImage(w, { playsBack: false });

		const error = await rejection(
			w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" }),
		);

		assert.ok(isSnapshotError(error));
		assert.ok(error.message.includes("then run `atomic snapshots restore --into "), error.message);
		assert.doesNotMatch(error.message, /--chain|CHAIN_ID/u);
	});

	test("plays nothing back when Windows doesn't say whether the image is attached and another program holds it open", async () => {
		const w = world();
		await pendingLogImage(w);
		const before = sha256(w.image);
		w.standIn.update((model) => {
			model.heldOpen = [w.image];
		});

		const error = await rejection(
			w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs", chain: "chain-b" }),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "io");
		assert.match(
			error.message,
			/Windows didn't say whether the image is attached, and its file couldn't be opened for Atomic alone/u,
		);
		assert.doesNotMatch(error.message, /select vdisk/u, "no diskpart commands for an image whose state isn't known");
		assert.match(
			error.message,
			/First confirm that it is this worktree's own image and that nothing has it attached/u,
		);
		assert.deepEqual(w.standIn.callsTo("diskpart.exe"), []);
		assert.deepEqual(w.standIn.callsTo("Mount-DiskImage"), []);
		assert.equal(sha256(w.image), before);
	});

	test("gives no diskpart commands when the image doesn't show its chain's identity after diskpart, or can't be read", async () => {
		for (const leftBehind of ["another-identity", "unreadable"] as const) {
			const w = world();
			await pendingLogImage(w, { playsBack: false });
			// What diskpart leaves: its log still pending, but the file no longer shows the chain's identity, or isn't a VHDX.
			const left = join(w.dir, `left-${leftBehind}.vhdx`);
			if (leftBehind === "another-identity") {
				writeVhdxFixture(left);
				markVhdxLogPending(left, PENDING_LOG);
			} else {
				writeFileSync(left, "not a VHDX");
			}
			w.standIn.update((model) => {
				model.diskpartWrites[w.image] = left;
			});

			const error = await rejection(
				w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs", chain: "chain-b" }),
			);

			assert.ok(isSnapshotError(error), leftBehind);
			assert.match(
				error.message,
				leftBehind === "another-identity"
					? /its log is still there after diskpart/u
					: /Atomic couldn't read its headers after diskpart/u,
			);
			assert.doesNotMatch(error.message, /select vdisk/u, leftBehind);
			assert.match(error.message, /First confirm that it is this worktree's own image/u, leftBehind);
		}
	});

	test("never detaches an attachment something else made between the check and the play-back", async () => {
		const w = world();
		await pendingLogImage(w);
		// Attached by another program after Atomic found it detached: diskpart's own attach fails.
		w.standIn.update((model) => {
			model.attached = [w.image];
		});

		const error = await rejection(
			w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs", chain: "chain-b" }),
		);

		assert.ok(isSnapshotError(error));
		assert.match(
			error.message,
			/its log is still there after diskpart \(Virtual Disk Service error: The virtual disk is already attached\.\)/u,
		);
		assert.deepEqual(w.standIn.read().attached, [w.image], "the other attachment is still there");
		assert.deepEqual(w.standIn.callsTo("Mount-DiskImage"), []);
	});

	test("refuses to mount an image diskpart left attached after playing its log back", async () => {
		const w = world();
		await pendingLogImage(w);
		w.standIn.update((model) => {
			model.diskpartLeavesAttached = [w.image];
		});

		const error = await rejection(
			w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs", chain: "chain-b" }),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "io");
		assert.match(error.message, /diskpart left it attached/u);
		assert.deepEqual(w.standIn.callsTo("Mount-DiskImage"), []);
	});

	test("plays nothing back in an image that doesn't carry its chain's disk identity", async () => {
		const w = world();
		markVhdxLogPending(w.image, PENDING_LOG);
		const before = sha256(w.image);
		w.standIn.update((model) => knowImage(model, w.image, "{P3}"));

		const error = await rejection(
			w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs", chain: "chain-b" }),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "io");
		assert.match(error.message, /it doesn't carry the disk identity of chain chain-b/u);
		assert.doesNotMatch(
			error.message,
			/select vdisk/u,
			"no diskpart commands for an image that isn't shown to be its own",
		);
		assert.deepEqual(w.standIn.callsTo("diskpart.exe"), []);
		assert.equal(sha256(w.image), before);
	});

	test("plays nothing back in an image whose path diskpart's commands can't name exactly, and gives no commands for it", async () => {
		const w = world();
		await pendingLogImage(w);
		const image = join(w.dir, "images", "wörktree.vhdx");
		copyFileSync(w.image, image);
		const before = sha256(image);
		const own = await readVhdxIdentity(join(w.dir, "played-back.vhdx"));
		w.standIn.update((model) => knowImage(model, image, dataGuid(own)));

		const error = await rejection(
			w.controller.mount({ imagePath: image, mountPoint: w.mountPoint, format: "vhdx-ntfs", chain: "chain-b" }),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "io");
		assert.match(error.message, /its path can't be written into diskpart's commands exactly/u);
		assert.doesNotMatch(error.message, /select vdisk/u);
		assert.deepEqual(w.standIn.callsTo("diskpart.exe"), []);
		assert.equal(sha256(image), before);
	});

	test("an image Windows refuses to attach in an elevated shell isn't reported as missing privileges", async () => {
		const w = world();
		w.standIn.update((model) => {
			knowImage(model, w.image, "{P3}");
			model.fail["Mount-DiskImage"] = "Access is denied.";
		});

		const error = await rejection(
			w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs", chain: "chain-b" }),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "io");
		assert.match(error.message, /Access is denied/u);
		assert.deepEqual(w.standIn.callsTo("diskpart.exe"), [], "an image without a pending log isn't played back");
	});

	test("leaves the identity of an image Windows has attached already, and shows it at the folder", async () => {
		const w = world();
		const before = sha256(w.image);
		const own = await readVhdxIdentity(w.image);
		w.standIn.update((model) => knowImage(model, w.image, dataGuid(own), { attached: true }));

		await w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs", chain: "chain-b" });

		assert.equal(sha256(w.image), before);
		assert.deepEqual(w.standIn.callsTo("Mount-DiskImage"), []);
		assert.deepEqual(folderPaths(w), [VOLUME, `${w.mountPoint}\\`]);
	});

	test("an image that already carries its chain's identity is attached without asking Windows about it first", async () => {
		const mounts = [];
		for (const chain of ["chain-b", undefined]) {
			const w = world();
			await assignWorktreeImageIdentity({ imagePath: w.image, format: "vhdx-ntfs", chain: "chain-b" });
			const before = sha256(w.image);
			const own = await readVhdxIdentity(w.image);
			w.standIn.update((model) => knowImage(model, w.image, dataGuid(own)));

			await w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs", chain });

			assert.equal(sha256(w.image), before);
			assert.deepEqual(w.standIn.read().attached, [w.image]);
			mounts.push(powershellRuns(w));
		}
		assert.equal(mounts[0], mounts[1], "as many PowerShell runs as a mount that names no chain");
	});

	test("without a chain, attaches the image with the identity it carries", async () => {
		const w = world();
		const before = sha256(w.image);
		const own = await readVhdxIdentity(w.image);
		w.standIn.update((model) => knowImage(model, w.image, dataGuid(own)));

		await w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" });

		assert.equal(sha256(w.image), before);
		assert.deepEqual(w.standIn.read().attached, [w.image]);
	});

	test("an image whose identity can't be read before attaching is still attached, and checked after", async () => {
		const w = world();
		writeFileSync(w.image, Buffer.alloc(64 * 1024));
		w.standIn.update((model) => knowImage(model, w.image, "{0a0a0a0a-1111-4222-8333-444444444444}"));

		await w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs", chain: "chain-b" });

		assert.deepEqual(w.standIn.read().attached, [w.image]);
		assert.deepEqual(folderPaths(w), [VOLUME, `${w.mountPoint}\\`]);
	});

	test("creates a missing mount folder, with its parents, without the PowerShell that prepares a folder", async () => {
		const w = world();
		const own = await readVhdxIdentity(w.image);
		const nested = join(w.dir, "work", "trees", "repo");
		w.standIn.update((model) => knowImage(model, w.image, dataGuid(own)));

		await w.controller.prepareMountPoint!(nested);

		assert.ok(existsSync(nested));
		assert.deepEqual(scriptsRun(w, "AtomicMountPoint"), 0);
	});

	test("refuses a second copy of a chain's image while the first is attached, and attaches nothing", async () => {
		const w = world();
		const own = await readVhdxIdentity(w.image);
		const twin = join(w.dir, "images", "twin.vhdx");
		w.standIn.update((model) => {
			knowImage(model, w.image, dataGuid(own));
			model.images[twin] = 5;
			model.attached.push(twin);
			model.disks.push({
				...imageDisk(5, twin, "{5a5a5a5a-1111-4222-8333-444444444444}", OTHER_VOLUME),
				Guid: `{${own.diskGuid}}`,
			});
		});

		const error = await rejection(
			w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" }),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "mount-mismatch");
		assert.equal(error.retryable, false);
		assert.equal(
			error.message,
			`Can't attach the worktree image "${w.image}": the attached disk image "${twin}" has the same disk identity, ` +
				"so Windows would show one image's files in the other's folder. They are copies of the same snapshot chain. " +
				"Close the session that uses the other worktree (its save detaches it), then try again; to use both at once, fork one into a new chain with `atomic snapshots fork`.",
		);
		assert.deepEqual(w.standIn.read().attached, [twin]);
	});

	test("refuses when Windows shows the image's partition with another GUID than the file holds", async () => {
		const w = world();
		w.standIn.update((model) => knowImage(model, w.image, "{6b6b6b6b-1111-4222-8333-444444444444}"));

		const error = await rejection(
			w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" }),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "mount-mismatch");
		assert.equal(
			error.message,
			`Can't attach the worktree image "${w.image}": Windows reports its partition as {6b6b6b6b-1111-4222-8333-444444444444}, not the partition the image file holds. Nothing was mounted at "${w.mountPoint}". ` +
				"Detach any other copy of this image (Get-DiskImage, Dismount-DiskImage in an administrator shell) and run the command again; if it happens again, restore the chain into a new folder with `atomic snapshots restore --chain CHAIN_ID --into DIR`.",
		);
		assert.deepEqual(w.standIn.read().attached, []);
	});

	test("refuses a folder that shows another disk's volume, naming that disk's image", async () => {
		const w = world();
		const own = await readVhdxIdentity(w.image);
		const other = join(w.dir, "images", "other.vhdx");
		w.standIn.update((model) => {
			knowImage(model, w.image, dataGuid(own));
			model.images[other] = 7;
			model.attached.push(other);
			const disk = imageDisk(7, other, "{7c7c7c7c-1111-4222-8333-444444444444}", OTHER_VOLUME);
			disk.partitions[1]?.AccessPaths.push(`${w.mountPoint}\\`);
			model.disks.push(disk);
		});

		const error = await rejection(
			w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" }),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "mount-mismatch");
		assert.equal(
			error.message,
			`The folder "${w.mountPoint}" shows another disk's volume (${other}), not this worktree's image "${w.image}". ` +
				`Atomic didn't attach or save anything there. Check that volume for edits made in the folder, then remove the mount point in an administrator shell (mountvol "${w.mountPoint}\\" /D) and try again.`,
		);
		assert.deepEqual(w.standIn.read().attached, [other]);
	});

	test("says the other volume is unknown when Windows names none", async () => {
		const w = world();
		const own = await readVhdxIdentity(w.image);
		w.standIn.update((model) => {
			knowImage(model, w.image, dataGuid(own));
			model.shadowedAfterAdd[`${w.mountPoint}\\`] = "";
		});

		const error = await rejection(
			w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" }),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "mount-mismatch");
		assert.match(
			error.message,
			/^The folder ".*" shows another disk's volume \(unknown\), not this worktree's image /u,
		);
	});

	/**
	 * A folder Windows shows as a reparse point that Node can neither see nor create (`target`, as for a volume mount
	 * point whose volume is gone), so the PowerShell that prepares a folder decides. Linux can't make one: the folder sits
	 * under a file, which stops Node, and the stand-in answers for its reparse point.
	 */
	function reparsePointNodeCantSee(w: World, target: string): string {
		const blocker = join(w.dir, "blocker");
		writeFileSync(blocker, "");
		const folder = join(blocker, "wt");
		w.standIn.update((model) => {
			model.staleMountPoints[`${folder}\\`] = target;
		});
		return folder;
	}

	test("refuses to mount at a reparse point that isn't a volume mount point", async () => {
		const w = world();
		const own = await readVhdxIdentity(w.image);
		w.standIn.update((model) => knowImage(model, w.image, dataGuid(own)));
		const link = reparsePointNodeCantSee(w, "");

		const error = await rejection(w.controller.mount({ imagePath: w.image, mountPoint: link, format: "vhdx-ntfs" }));

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "mount-mismatch");
		assert.equal(error.retryable, false);
		assert.equal(
			error.message,
			`"${link}" is a link (not a volume mount point), not a folder Atomic can attach a worktree image at. Remove the link or choose another folder.`,
		);
		assert.deepEqual(w.standIn.callsTo("Mount-DiskImage"), []);
	});

	test("names where a reparse point leads when it isn't a volume mount point", async () => {
		const w = world();
		const link = reparsePointNodeCantSee(w, "\\??\\C:\\elsewhere");

		const error = await rejection(w.controller.prepareMountPoint!(link));

		assert.equal(
			error.message,
			`"${link}" is a link (\\??\\C:\\elsewhere), not a folder Atomic can attach a worktree image at. Remove the link or choose another folder.`,
		);
	});

	test("reports a mount folder it couldn't make ready with what PowerShell said", async () => {
		const w = world();
		const stale = reparsePointNodeCantSee(w, "\\??\\Volume{33333333-aaaa-bbbb-cccc-000000000003}\\");
		w.standIn.update((model) => {
			model.fail["AtomicMountPoint.Remove"] = "refused";
		});

		const error = await rejection(w.controller.prepareMountPoint!(stale));

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "io");
		assert.equal(error.retryable, false);
		assert.match(
			error.message,
			new RegExp(
				`^Failed to prepare the mount folder "${escapeRegExp(stale)}": .*Could not remove the mount point of a missing volume at ${escapeRegExp(stale)}\\\\$`,
				"u",
			),
		);
	});

	test("a folder path Windows won't add fails the mount with what PowerShell said, and leaves the image detached", async () => {
		const w = world();
		const own = await readVhdxIdentity(w.image);
		w.standIn.update((model) => {
			knowImage(model, w.image, dataGuid(own));
			model.fail["Add-PartitionAccessPath"] = "The parameter is incorrect.";
		});

		const failed = await rejection(
			w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" }),
		);

		assert.ok(isSnapshotError(failed));
		assert.equal(failed.code, "io");
		assert.ok(failed.message.startsWith(`Failed to mount VHDX "${w.image}" at "${w.mountPoint}": `), failed.message);
		assert.ok(failed.message.endsWith("The parameter is incorrect."), failed.message);
		assert.deepEqual(w.standIn.read().attached, []);
	});

	test("reports an attach Windows refuses with what PowerShell said, and missing privileges only outside an elevated shell", async () => {
		const w = world();
		const own = await readVhdxIdentity(w.image);
		w.standIn.update((model) => {
			knowImage(model, w.image, dataGuid(own));
			model.fail["Mount-DiskImage"] = "The file or directory is corrupted and unreadable.";
		});

		const failed = await rejection(
			w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" }),
		);
		assert.ok(isSnapshotError(failed));
		assert.equal(failed.code, "io");
		assert.equal(failed.retryable, false);
		assert.ok(failed.message.startsWith(`Failed to mount VHDX "${w.image}" at "${w.mountPoint}": `), failed.message);
		assert.ok(failed.message.endsWith("The file or directory is corrupted and unreadable."), failed.message);

		// The script checks first that it runs elevated, so Windows denying the attach after that isn't about privileges.
		w.standIn.update((model) => {
			model.fail["Mount-DiskImage"] = "Access is denied.";
		});
		const denied = await rejection(
			w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" }),
		);
		assert.ok(isSnapshotError(denied));
		assert.equal(denied.code, "io");
		assert.ok(denied.message.endsWith("Access is denied."), denied.message);

		w.standIn.update((model) => {
			model.admin = false;
		});
		const notElevated = await rejection(
			w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" }),
		);
		assert.ok(isSnapshotError(notElevated));
		assert.equal(notElevated.code, "privileges");
		assert.match(notElevated.message, /needs an Administrator shell or a mount helper/u);
	});
});

controllerTest("detaching a worktree image with the built-in Windows controller", () => {
	/** A world whose image is attached and shown at its folder. */
	async function attached(change: (model: WindowsStorageModel, w: World) => void = () => {}): Promise<World> {
		const w = world();
		const own = await readVhdxIdentity(w.image);
		w.standIn.update((model) => {
			knowImage(model, w.image, dataGuid(own), { folder: w.mountPoint });
			change(model, w);
		});
		return w;
	}
	const LOCKED = VOLUME.slice(0, -1);

	test("removes the folder's path and detaches the image nothing uses, reporting nothing forced", async () => {
		const w = await attached();

		const outcome = await w.controller.unmount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" });

		assert.equal(outcome, undefined);
		assert.deepEqual(w.standIn.read().attached, []);
		assert.deepEqual(folderPaths(w), [VOLUME]);
	});

	test("refuses to detach while programs use the worktree, naming each once, and keeps it attached", async () => {
		const w = await attached((model) => {
			model.lockFailures[LOCKED] = 3;
			model.holders = ["4242\tCode.exe", "4242\tCode Helper.exe", "x\tnot-a-process", "77\tnode.exe"];
		});

		const error = await rejection(
			w.controller.unmount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" }),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "busy");
		assert.equal(error.retryable, true);
		assert.equal(
			error.message,
			`Windows can't detach the worktree image at "${w.mountPoint}" to save it, because programs are using the folder: Code.exe (pid 4242), node.exe (pid 77). ` +
				"Stop them (or leave the folder and close them), then save again. To detach anyway, run `atomic snapshots save --force`: " +
				"those programs then lose their open files and fail their writes.",
		);
		assert.equal(isUnnamedHolderRefusal(error), false);
		assert.deepEqual(w.standIn.read().attached, [w.image]);
		assert.deepEqual(folderPaths(w), [VOLUME, `${w.mountPoint}\\`]);
		assert.equal(scriptsRun(w, "AtomicWorktreeVolume"), 1, "a program Windows names refuses the detach at once");
	});

	test("names at most eight programs that use the worktree", async () => {
		const w = await attached((model) => {
			model.lockFailures[LOCKED] = 3;
			model.holders = Array.from({ length: 10 }, (_, i) => `${100 + i}\tp${i}.exe`);
		});

		const error = await rejection(
			w.controller.unmount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" }),
		);

		assert.match(
			error.message,
			/using the folder: p0\.exe \(pid 100\), p1\.exe \(pid 101\), p2\.exe \(pid 102\), p3\.exe \(pid 103\), p4\.exe \(pid 104\), p5\.exe \(pid 105\), p6\.exe \(pid 106\), p7\.exe \(pid 107\)\. Stop them/u,
		);
	});

	test("detaches anyway when only the processes the caller lets go use the worktree, and reports them", async () => {
		const w = await attached((model) => {
			model.lockFailures[LOCKED] = 4;
			startedBy(model, [
				[32, "134000000000001500"],
				[31, "134000000000001000"],
			]);
			model.holdersQueue = [
				["31\tpwsh.exe\t134000000000001000", "32\tatomic.exe\t134000000000001500"],
				["31\tpwsh.exe\t134000000000001000"],
			];
		});

		const outcome = await w.controller.unmount({
			imagePath: w.image,
			mountPoint: w.mountPoint,
			format: "vhdx-ntfs",
			forceWhenOnlyHeldBy: [31, 32],
		});

		assert.deepEqual(outcome, { forcedWhileInUse: ["pwsh.exe (pid 31)"] });
		assert.deepEqual(w.standIn.read().attached, []);
	});

	test("keeps the programs the first ask named when the forced detach names none", async () => {
		const w = await attached((model) => {
			model.lockFailures[LOCKED] = 3;
			startedBy(model, [[31, "134000000000001000"]]);
			model.holders = ["31\tpwsh.exe\t134000000000001000"];
		});

		const outcome = await w.controller.unmount({
			imagePath: w.image,
			mountPoint: w.mountPoint,
			format: "vhdx-ntfs",
			forceWhenOnlyHeldBy: [31],
		});

		assert.deepEqual(outcome, { forcedWhileInUse: ["pwsh.exe (pid 31)"] });
		assert.equal(scriptsRun(w, "AtomicWorktreeVolume"), 2, "the first detach and the forced one");
	});

	// Windows gives the ID of a process that has exited to later processes: a process named by an ID the caller lets go
	// counts as that process only while it is one of the processes that started Atomic, read again now, and started when
	// Windows says the holder did.
	for (const [title, setUp] of [
		[
			"a later process got the ID of one that started Atomic",
			(model: WindowsStorageModel) => {
				startedBy(model, [[31, "134000000000001000"]]);
				model.holders = ["31\tpwsh.exe\t134000000000001700"];
			},
		],
		[
			"it started a microsecond later, which a JavaScript number can't tell apart",
			(model: WindowsStorageModel) => {
				assert.equal(Number(134000000000001030n), Number(134000000000001020n));
				startedBy(model, [[31, "134000000000001020"]]);
				model.holders = ["31\tpwsh.exe\t134000000000001030"];
			},
		],
		[
			"the ID no longer names one of the processes that started Atomic",
			(model: WindowsStorageModel) => {
				startedBy(model, [[32, "134000000000001500"]]);
				model.holders = ["31\tpwsh.exe\t134000000000001000"];
			},
		],
		[
			"the process that holds it is named without when it started",
			(model: WindowsStorageModel) => {
				startedBy(model, [[31, "134000000000001000"]]);
				model.holders = ["31\tpwsh.exe"];
			},
		],
		[
			"Windows' process table can't be read",
			(model: WindowsStorageModel) => {
				model.holders = ["31\tpwsh.exe\t134000000000001000"];
			},
		],
	] as const) {
		test(`refuses when a process the caller lets go can't be told apart from a later one: ${title}`, async () => {
			const w = await attached((model) => {
				model.lockFailures[LOCKED] = 3;
				setUp(model);
			});

			const error = await rejection(
				w.controller.unmount({
					imagePath: w.image,
					mountPoint: w.mountPoint,
					format: "vhdx-ntfs",
					forceWhenOnlyHeldBy: [process.pid, 31],
				}),
			);

			assert.ok(isSnapshotError(error));
			assert.equal(error.code, "busy");
			assert.match(error.message, /using the folder: pwsh\.exe \(pid 31\)\. Stop them/u);
			assert.deepEqual(w.standIn.read().attached, [w.image]);
			assert.equal(scriptsRun(w, "AtomicWorktreeVolume"), 1, "no forced detach");
		});
	}

	test("detaches anyway when only this process uses the worktree, which no later process can be", async () => {
		const w = await attached((model) => {
			model.lockFailures[LOCKED] = 3;
			model.holders = [`${process.pid}\tnode.exe`];
		});

		const outcome = await w.controller.unmount({
			imagePath: w.image,
			mountPoint: w.mountPoint,
			format: "vhdx-ntfs",
			forceWhenOnlyHeldBy: [process.pid],
		});

		assert.deepEqual(outcome, { forcedWhileInUse: [`node.exe (pid ${process.pid})`] });
		assert.deepEqual(w.standIn.read().attached, []);
	});

	test("refuses when any other program uses the worktree too", async () => {
		const w = await attached((model) => {
			model.lockFailures[LOCKED] = 3;
			startedBy(model, [[31, "134000000000001000"]]);
			model.holders = ["31\tpwsh.exe\t134000000000001000", "40\teditor.exe\t134000000000000900"];
		});

		const error = await rejection(
			w.controller.unmount({
				imagePath: w.image,
				mountPoint: w.mountPoint,
				format: "vhdx-ntfs",
				forceWhenOnlyHeldBy: [31],
			}),
		);

		assert.match(error.message, /using the folder: pwsh\.exe \(pid 31\), editor\.exe \(pid 40\)\. Stop them/u);
		assert.deepEqual(w.standIn.read().attached, [w.image]);
		assert.equal(scriptsRun(w, "AtomicWorktreeVolume"), 1, "no forced detach");
	});

	test("starts no try once a late timer wakes past the 7 seconds, though a try then would detach", async () => {
		// The first detach finds the volume held; the next would detach it, but the wait before it wakes 7.2 s late.
		const w = await attached((model) => {
			model.refusedDetaches[LOCKED] = 1;
		});
		const now = performance.now.bind(performance);
		const clock = vi.spyOn(performance, "now").mockImplementation(() => now() + lateTimer.clockAheadMs);
		lateTimer.lateByMs = 7_200;
		try {
			const error = await rejection(
				w.controller.unmount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" }),
			);
			assert.ok(isSnapshotError(error));
			assert.equal(error.code, "busy");
			assert.equal(isUnnamedHolderRefusal(error), true);
		} finally {
			clock.mockRestore();
			lateTimer.lateByMs = 0;
			lateTimer.clockAheadMs = 0;
		}
		assert.equal(scriptsRun(w, "AtomicWorktreeVolume"), 1, "no try after the late wake");
		assert.deepEqual(w.standIn.read().attached, [w.image]);
	}, 60_000);

	test("detaches once something Windows doesn't name lets go of the worktree", async () => {
		// As an antivirus scan or the search indexer holds a volume that was just written: the first detach finds it held.
		const w = await attached((model) => {
			model.refusedDetaches[LOCKED] = 1;
		});

		const outcome = await w.controller.unmount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" });

		assert.equal(outcome, undefined);
		assert.deepEqual(w.standIn.read().attached, []);
		assert.equal(scriptsRun(w, "AtomicWorktreeVolume"), 2, "the detach was tried again, once");
	}, 60_000);

	test("refuses when Windows names nobody until the retries run out, even with processes the caller lets go", async () => {
		const w = await attached((model) => {
			model.refusedDetaches[LOCKED] = -1;
		});

		const error = await rejection(
			w.controller.unmount({
				imagePath: w.image,
				mountPoint: w.mountPoint,
				format: "vhdx-ntfs",
				forceWhenOnlyHeldBy: [31],
			}),
		);
		assert.ok(scriptsRun(w, "AtomicWorktreeVolume") > 1, "the detach was tried again");
		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "busy");
		assert.equal(isUnnamedHolderRefusal(error), true);
		assert.ok(
			error.message.startsWith(
				`Windows can't detach the worktree image at "${w.mountPoint}" to save it, because programs are using the folder (a shell or editor whose current folder is inside it, or a program watching it). Stop them`,
			),
			error.message,
		);

		const none = await rejection(
			w.controller.unmount({
				imagePath: w.image,
				mountPoint: w.mountPoint,
				format: "vhdx-ntfs",
				forceWhenOnlyHeldBy: [],
			}),
		);
		assert.ok(isSnapshotError(none));
		assert.equal(none.code, "busy");
		assert.deepEqual(w.standIn.read().attached, [w.image]);
	}, 60_000);

	test("with force, detaches in one run although programs use the worktree, and reports them", async () => {
		const w = await attached((model) => {
			model.lockFailures[LOCKED] = 3;
			model.holders = ["40\teditor.exe"];
		});

		const outcome = await w.controller.unmount({
			imagePath: w.image,
			mountPoint: w.mountPoint,
			format: "vhdx-ntfs",
			force: true,
		});

		assert.deepEqual(outcome, { forcedWhileInUse: ["editor.exe (pid 40)"] });
		assert.deepEqual(w.standIn.read().attached, []);
		assert.equal(scriptsRun(w, "AtomicWorktreeVolume"), 1, "one detach");
	});

	test("says nothing was saved when other programs open the image file during the detach, and names them", async () => {
		const w = await attached((model) => {
			model.fail["Dismount-DiskImage"] =
				"The process cannot access the file because it is being used by another process.";
			model.failId["Dismount-DiskImage"] = "HRESULT 0x80070020";
			model.holders = ["9\tbackup.exe", "12\tsync.exe"];
		});

		const error = await rejection(
			w.controller.unmount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" }),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "busy");
		assert.equal(error.retryable, true);
		assert.equal(
			error.message,
			`Nothing was saved: Windows couldn't finish detaching the worktree at "${w.mountPoint}", because another program (backup.exe (pid 9), sync.exe (pid 12)) opened its image "${w.image}" meanwhile. ` +
				"Close that program, such as a backup or sync tool, then save again.",
		);
	});

	test("locks each volume of an image that has two before it detaches the image", async () => {
		const w = await attached((model) => {
			model.disks
				.find((disk) => disk.Number === 3)!
				.partitions.push({
					PartitionNumber: 3,
					Guid: "{P3B}",
					Type: "Basic",
					Size: 1_073_741_824,
					AccessPaths: [OTHER_VOLUME],
				});
		});

		await w.controller.unmount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" });

		assert.deepEqual(w.standIn.callsTo("AtomicWorktreeVolume.LockAndDismount"), [
			[LOCKED],
			[OTHER_VOLUME.slice(0, -1)],
		]);
		assert.deepEqual(w.standIn.read().attached, []);
	});

	test("reports any other failed detach with what PowerShell said", async () => {
		const w = await attached((model) => {
			model.fail["Dismount-DiskImage"] = "The device is not ready.";
		});

		const error = await rejection(
			w.controller.unmount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" }),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "io");
		assert.ok(error.message.startsWith(`Failed to dismount VHDX "${w.image}": `), error.message);
		assert.ok(error.message.endsWith("The device is not ready."), error.message);
	});
});

describe("when a Windows detach that something unnamed holds is tried again", () => {
	test("waits as a held rename does, shortened so a try as long as the last one ends within 7 s of the first refusal", () => {
		// [retry, ms since the first refusal, ms the last try ran] → ms to wait, or undefined to refuse.
		for (const [retry, elapsedMs, lastRunMs, wait] of [
			[0, 0, 300, 100],
			[1, 400, 300, 200],
			[5, 3_000, 300, 3_000],
			[9, 3_000, 300, 3_000],
			[2, 6_500, 300, 200],
			[1, 6_700, 300, 0],
			[0, 6_800, 300, undefined],
			[0, 0, 7_001, undefined],
			[0, 7_000, 0, 0],
			[0, 7_001, 0, undefined],
		] as const) {
			assert.equal(
				windowsUnnamedHolderRetryWait(retry, elapsedMs, lastRunMs),
				wait,
				`${retry}, ${elapsedMs}, ${lastRunMs}`,
			);
		}
	});

	test("starts a try only while one as long as the last ends within 7 s of the first refusal, also after a late timer", () => {
		// [ms since the first refusal, ms the last try ran] → whether a try may start now.
		for (const [elapsedMs, lastRunMs, fits] of [
			[6_700, 300, true],
			[6_701, 300, false],
			[7_000, 0, true],
			[7_200, 0, false],
			[0, 7_001, false],
		] as const) {
			assert.equal(windowsUnnamedHolderTryFits(elapsedMs, lastRunMs), fits, `${elapsedMs}, ${lastRunMs}`);
		}
	});
});

controllerTest("the current folder of a process inside a worktree the Windows controller detaches", () => {
	async function attachedFrom(): Promise<World & { readonly inside: string }> {
		const w = world();
		const own = await readVhdxIdentity(w.image);
		w.standIn.update((model) => knowImage(model, w.image, dataGuid(own), { folder: w.mountPoint }));
		const inside = join(w.mountPoint, "src");
		mkdirSync(inside);
		process.chdir(inside);
		return { ...w, inside };
	}

	test("moves out of the worktree to detach it, and back once it is attached again", async () => {
		const w = await attachedFrom();

		await w.controller.unmount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" });
		assert.equal(process.cwd(), w.dir);

		await w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" });
		assert.equal(process.cwd(), w.inside);

		process.chdir(w.dir);
		await w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" });
		assert.equal(process.cwd(), w.dir, "the folder is restored once");
	});

	test("goes back when the same folder is attached again under another spelling of its case", async () => {
		const w = await attachedFrom();

		await w.controller.unmount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" });
		await w.controller.mount({ imagePath: w.image, mountPoint: join(w.dir, "REPO"), format: "vhdx-ntfs" });

		assert.equal(process.cwd(), w.inside);
	});

	test("stays where it was when the detach is refused", async () => {
		const w = await attachedFrom();
		w.standIn.update((model) => {
			model.lockFailures[VOLUME.slice(0, -1)] = 3;
			model.holders = ["40\teditor.exe"];
		});

		await rejection(w.controller.unmount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" }));

		assert.equal(process.cwd(), w.inside);
	});

	test("stays where it was, and forces no detach, when stopped while checking who holds the worktree", async () => {
		const w = await attachedFrom();
		w.standIn.update((model) => {
			model.lockFailures[VOLUME.slice(0, -1)] = 3;
			startedBy(model, [[31, "134000000000001000"]]);
			model.holders = ["31\tpwsh.exe\t134000000000001000"];
			// The detach's own search for programs run from the worktree answers at once; the reading of Windows'
			// process table that checks the holder hangs for a minute.
			model.processListingDelaysMs = [0, 60_000];
		});
		const stop = new AbortController();

		let settled = false;
		const unmounting = rejection(
			w.controller.unmount({
				imagePath: w.image,
				mountPoint: w.mountPoint,
				format: "vhdx-ntfs",
				forceWhenOnlyHeldBy: [process.pid, 31],
				signal: stop.signal,
			}),
		).finally(() => {
			settled = true;
		});
		// However long the stand-in's PowerShell takes to start on a loaded machine, the unmount reaches the holder check.
		while (w.standIn.callsTo("Get-CimInstance").length < 2) {
			assert.equal(settled, false, "the holder check reads the process table");
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		const stoppedAt = performance.now();
		stop.abort(new Error("stopped"));
		const error = await unmounting;

		assert.ok(performance.now() - stoppedAt < 30_000, "settles without waiting for the process table");
		assert.equal(error.message, "stopped");
		assert.equal(process.cwd(), w.inside);
		assert.equal(scriptsRun(w, "AtomicWorktreeVolume"), 1, "no forced detach");
		assert.deepEqual(w.standIn.read().attached, [w.image]);
	}, 120_000);

	test("stays where it was when the detach fails", async () => {
		const w = await attachedFrom();
		w.standIn.update((model) => {
			model.fail["Dismount-DiskImage"] = "The device is not ready.";
		});

		await rejection(w.controller.unmount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" }));

		assert.equal(process.cwd(), w.inside);
	});

	test("a process outside the worktree stays where it is", async () => {
		const w = await attachedFrom();
		process.chdir(w.dir);

		await w.controller.unmount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" });
		process.chdir(join(w.dir, "images"));
		await w.controller.mount({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" });

		assert.equal(process.cwd(), join(w.dir, "images"));
	});
});

controllerTest("what the built-in Windows controller says is mounted and attached", () => {
	test("names the image whose volume a folder shows, with or without a trailing backslash", async () => {
		const w = world();
		asMountedFolder(w);
		w.standIn.update((model) => knowImage(model, w.image, "{P3}", { folder: w.mountPoint }));

		assert.equal(await w.controller.mountedImagePath!(w.mountPoint), w.image);
		assert.equal(await w.controller.mountedImagePath!(`${w.mountPoint}\\\\`), w.image);
		assert.equal(await w.controller.isMounted!(w.mountPoint), true);
	});

	test("names the disk when the folder shows a disk that isn't an image", async () => {
		const w = world();
		asMountedFolder(w);
		w.standIn.update((model) => {
			const disk = imageDisk(4, "", "{P4}", OTHER_VOLUME);
			disk.partitions[1]?.AccessPaths.push(`${w.mountPoint}\\`);
			model.disks.push(disk);
		});

		assert.equal(await w.controller.mountedImagePath!(w.mountPoint), "MOUNTED:4");
	});

	test("finds nothing at a folder that shows no volume", async () => {
		const w = world();
		w.standIn.update((model) => knowImage(model, w.image, "{P3}", { attached: true }));

		assert.equal(await w.controller.mountedImagePath!(w.mountPoint), undefined);
		assert.equal(await w.controller.isMounted!(w.mountPoint), false);
	});

	test("says it can't tell, and why, when Windows doesn't answer", async () => {
		const w = world();
		asMountedFolder(w);
		w.standIn.update((model) => {
			model.fail["Get-Partition"] = "The service is unavailable.";
		});

		const error = await rejection(w.controller.mountedImagePath!(w.mountPoint));

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "io");
		assert.equal(error.retryable, true);
		assert.equal(
			error.message,
			`Windows couldn't tell whether a worktree image is mounted at "${w.mountPoint}": The service is unavailable.`,
		);
		await assert.rejects(w.controller.isMounted!(w.mountPoint), /couldn't tell/u);
	});

	test("reports an image as attached only while Windows has it attached", async () => {
		const w = world();
		w.standIn.update((model) => knowImage(model, w.image, "{P3}"));
		assert.deepEqual(await w.controller.attachedDevices!(w.image), []);

		w.standIn.update((model) => {
			model.attached.push(w.image);
		});
		assert.deepEqual(await w.controller.attachedDevices!(w.image), [w.image]);

		assert.deepEqual(await w.controller.attachedDevices!(join(w.dir, "images", "missing.vhdx")), []);
	});

	test("throws what Windows said when it can't tell whether an image is attached", async () => {
		const w = world();
		w.standIn.update((model) => {
			knowImage(model, w.image, "{P3}");
			model.fail["Get-DiskImage"] = "The virtual disk service is stopping.";
		});

		await assert.rejects(w.controller.attachedDevices!(w.image), /The virtual disk service is stopping\./u);
	});

	test("accepts a folder that shows this image's volume or none, and refuses one that shows another image", async () => {
		const w = world();
		const other = join(w.dir, "images", "other.vhdx");
		w.standIn.update((model) => knowImage(model, w.image, "{P3}", { folder: w.mountPoint }));
		await w.controller.verifyMountIdentity!({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" });
		await w.controller.verifyMountIdentity!({
			imagePath: w.image,
			mountPoint: join(w.dir, "elsewhere"),
			format: "vhdx-ntfs",
		});

		const error = await rejection(
			w.controller.verifyMountIdentity!({ imagePath: other, mountPoint: w.mountPoint, format: "vhdx-ntfs" }),
		);
		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "mount-mismatch");
		assert.equal(
			error.message,
			`The folder "${w.mountPoint}" shows another disk's volume (${w.image}), not this worktree's image "${other}". ` +
				`Atomic didn't attach or save anything there. Check that volume for edits made in the folder, then remove the mount point in an administrator shell (mountvol "${w.mountPoint}\\" /D) and try again.`,
		);
	});

	test("answers both questions in one run, and leaves the one Windows can't answer unanswered", async () => {
		const w = world();
		w.standIn.update((model) => knowImage(model, w.image, "{P3}", { folder: w.mountPoint }));
		assert.deepEqual(await readWindowsAttachment(w.image, `${w.mountPoint}\\\\`), {
			folderMounted: true,
			devices: [w.image],
		});

		w.standIn.update((model) => {
			model.fail["Get-Partition"] = "The service is unavailable.";
		});
		assert.deepEqual(await readWindowsAttachment(w.image, w.mountPoint), {
			folderMounted: undefined,
			devices: [w.image],
		});

		w.standIn.update((model) => {
			delete model.fail["Get-Partition"];
			model.fail["Get-DiskImage"] = "The virtual disk service is stopping.";
		});
		assert.deepEqual(await readWindowsAttachment(w.image, w.mountPoint), {
			folderMounted: true,
			devices: undefined,
		});
	});

	test("reports a volume check that fails with what PowerShell said", async () => {
		const w = world();
		w.standIn.update((model) => {
			knowImage(model, w.image, "{P3}", { folder: w.mountPoint });
			model.fail["Get-Partition"] = "The service is unavailable.";
		});

		const error = await rejection(
			w.controller.verifyMountIdentity!({ imagePath: w.image, mountPoint: w.mountPoint, format: "vhdx-ntfs" }),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "io");
		assert.ok(error.message.startsWith(`Failed to check which volume "${w.mountPoint}" shows: `), error.message);
		assert.ok(error.message.endsWith("The service is unavailable."), error.message);
	});
});

controllerTest("creating a worktree image with the built-in Windows controller", () => {
	test("refuses an image format Windows can't make, before running anything", async () => {
		const w = world();

		const error = await rejection(
			w.controller.createImage!({ imagePath: w.image, sizeBytes: 1 << 30, format: "apfs-sparseimage" }),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "os-mismatch");
		assert.equal(error.retryable, false);
		assert.equal(error.message, `Windows cannot create image format "apfs-sparseimage" (expected "vhdx-ntfs").`);
		assert.equal(powershellRuns(w), 0);
	});

	test("makes the image's folder, asks diskpart for a new file there, and moves the set-up image into place", async () => {
		const w = world();
		const image = join(w.dir, "new", "images", "wt.vhdx");

		await w.controller.createImage!({ imagePath: image, sizeBytes: 64 * 1024 * 1024, format: "vhdx-ntfs" });

		assert.ok(existsSync(image));
		assert.equal(w.standIn.callsTo("diskpart.exe").length, 1);
		assert.match(
			w.standIn.callsTo("diskpart.exe")[0]?.[0] ?? "",
			/^create vdisk file=".*[\\/]new[\\/]images[\\/]\.atomic-new-image-[^"\\/]+[\\/]image\.vhdx" maximum=64 type=expandable$/u,
		);
		assert.deepEqual(readdirSync(dirname(image)), ["wt.vhdx"]);
	});

	/** The image a creation made first under a new name in `folder`: what is left of it, and every detach of it. */
	function staged(w: World, folder: string) {
		const names = readdirSync(folder).filter((name) => name.startsWith(".atomic-new-image-"));
		const detaches = w.standIn
			.callsTo("Dismount-DiskImage")
			.map(([path]) => path ?? "")
			.filter((path) => path.includes(".atomic-new-image-"));
		return { names, detaches };
	}

	test("a creation that stops after attaching its image detaches it, confirms it, and removes the half-made image", async () => {
		const w = world();
		const image = join(w.dir, "images", "made.vhdx");
		w.standIn.update((model) => {
			model.fail["Format-Volume"] = "The volume couldn't be formatted.";
		});

		const error = await rejection(
			w.controller.createImage!({ imagePath: image, sizeBytes: 64 * 1024 * 1024, format: "vhdx-ntfs" }),
		);

		assert.ok(isSnapshotError(error));
		assert.ok(error.message.includes("The volume couldn't be formatted."), error.message);
		const left = staged(w, dirname(image));
		assert.equal(left.detaches.length, 1, "the staged image is detached by the controller");
		assert.deepEqual(left.names, [], "nothing of the half-made image is left");
		assert.deepEqual(w.standIn.read().attached, []);
		assert.equal(existsSync(image), false);
	});

	test("a creation whose staged image stays attached says so, names it, and keeps it", async () => {
		const w = world();
		const image = join(w.dir, "images", "made.vhdx");
		w.standIn.update((model) => {
			model.fail["Format-Volume"] = "The volume couldn't be formatted.";
			model.stuckAttachedLike = ["*.atomic-new-image-*"];
		});

		const error = await rejection(
			w.controller.createImage!({ imagePath: image, sizeBytes: 64 * 1024 * 1024, format: "vhdx-ntfs" }),
		);

		assert.ok(isSnapshotError(error));
		const [kept = ""] = staged(w, dirname(image)).names;
		const keptImage = join(dirname(image), kept, "image.vhdx");
		assert.ok(existsSync(keptImage), "the new image is kept");
		assert.ok(error.cause instanceof NewImageLeftAttached);
		assert.equal(error.cause.imagePath, keptImage);
		assert.ok(error.message.includes("The volume couldn't be formatted."), error.message);
		assert.ok(error.message.includes(`"${keptImage}" is still attached, so Atomic kept it`), error.message);
		assert.ok(error.message.includes("Dismount-DiskImage -ImagePath '"), error.message);
	});

	test("replaces an image already at the path asked for with the new one", async () => {
		const w = world();
		const image = join(w.dir, "images", "made.vhdx");
		writeFileSync(image, "the old image");
		w.standIn.update((model) => {
			model.images[image] = 9;
		});

		await w.controller.createImage!({ imagePath: image, sizeBytes: 64 * 1024 * 1024, format: "vhdx-ntfs" });

		assert.notEqual(readFileSync(image, "utf8"), "the old image");
		assert.deepEqual(staged(w, dirname(image)).names, []);
	});

	test("a creation stopped once its image is set up, before it is put in place, replaces nothing and says it was stopped", async () => {
		const w = world();
		const image = join(w.dir, "images", "made.vhdx");
		writeFileSync(image, "the old image");
		w.standIn.update((model) => {
			model.images[image] = 9;
			model.attached.push(image);
			model.hangOn = `Dismount-DiskImage:${image}`;
		});
		const stop = new AbortController();
		const creating = rejection(
			w.controller.createImage!({
				imagePath: image,
				sizeBytes: 64 * 1024 * 1024,
				format: "vhdx-ntfs",
				signal: stop.signal,
			}),
		);
		try {
			const deadline = Date.now() + 30_000;
			while (!w.standIn.callsTo("Dismount-DiskImage").some(([path]) => path === image)) {
				assert.ok(Date.now() < deadline, "the creation reached the old image's detach");
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			stop.abort(new Error("stopped by the test"));
			const error = await creating;
			assert.equal(error.message, "stopped by the test");
			assert.equal(readFileSync(image, "utf8"), "the old image", "nothing was put in place");
			assert.deepEqual(staged(w, dirname(image)).names, [], "the set-up image is removed");
		} finally {
			writeFileSync(`${w.standIn.stateFile}.release`, "");
		}
	});

	test("a creation stopped while it sets up its disk still has its image detached and removed, and leaves an old image as it was", async () => {
		const w = world();
		const image = join(w.dir, "images", "made.vhdx");
		writeFileSync(image, "the old image");
		w.standIn.update((model) => {
			model.images[image] = 9;
		});
		w.standIn.update((model) => {
			model.hangOn = "Format-Volume";
		});
		const stop = new AbortController();
		const creating = rejection(
			w.controller.createImage!({
				imagePath: image,
				sizeBytes: 64 * 1024 * 1024,
				format: "vhdx-ntfs",
				signal: stop.signal,
			}),
		);
		try {
			const deadline = Date.now() + 30_000;
			while (w.standIn.callsTo("Format-Volume").length === 0) {
				assert.ok(Date.now() < deadline, "the creation reached Format-Volume");
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			stop.abort();
			await creating;
			const left = staged(w, dirname(image));
			assert.equal(left.detaches.length, 1, "the controller detached the staged image after the stop");
			assert.deepEqual(left.names, []);
			assert.deepEqual(w.standIn.read().attached, []);
			assert.equal(readFileSync(image, "utf8"), "the old image");
		} finally {
			writeFileSync(`${w.standIn.stateFile}.release`, "");
		}
	});

	test("reports a failed diskpart with its exit code and output", async () => {
		const w = world();
		w.standIn.update((model) => {
			model.diskpartExit = 5;
			model.diskpartOutput = "Virtual Disk Service error: The file system is incompatible.";
		});

		const error = await rejection(
			w.controller.createImage!({ imagePath: w.image, sizeBytes: 64 * 1024 * 1024, format: "vhdx-ntfs" }),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "io");
		assert.ok(error.message.startsWith(`Failed to create VHDX "${w.image}": `), error.message);
		assert.ok(
			error.message.endsWith(
				"diskpart failed (exit 5): Virtual Disk Service error: The file system is incompatible.",
			),
			error.message,
		);
	});
});

controllerTest("attaching a Windows worktree image read-only to check it", () => {
	async function detached(): Promise<World & { readonly folder: string }> {
		const w = world();
		const folder = join(w.dir, "check");
		mkdirSync(folder);
		w.standIn.update((model) => knowImage(model, w.image, "{P3}"));
		return { ...w, folder };
	}

	test("attaches the image read-only at the folder, and its detach takes it away again", async () => {
		const w = await detached();

		const attached = await attachImageReadOnly(w.image, "vhdx-ntfs", w.folder);

		assert.equal(attached.root, w.folder);
		assert.deepEqual(w.standIn.callsTo("Mount-DiskImage"), [[w.image, "Access=ReadOnly"]]);
		assert.deepEqual(folderPaths(w), [VOLUME, `${w.folder}\\`]);
		await attached.detach();
		assert.deepEqual(w.standIn.read().attached, []);
		assert.deepEqual(folderPaths(w), [VOLUME]);
	});

	test("never plays back a pending log: a check writes nothing into the image", async () => {
		const w = await detached();
		writeVhdxFixture(w.image, { logGuid: "12345678-9abc-4def-8123-456789abcdef" });
		const before = sha256(w.image);

		const attached = await attachImageReadOnly(w.image, "vhdx-ntfs", w.folder);
		await attached.detach();

		assert.deepEqual(w.standIn.callsTo("diskpart.exe"), []);
		assert.equal(sha256(w.image), before);
	});

	test("refuses an image that is attached already, as attached by another program, and leaves it attached", async () => {
		const w = await detached();
		w.standIn.update((model) => {
			model.attached.push(w.image);
		});

		const error = await rejection(attachImageReadOnly(w.image, "vhdx-ntfs", w.folder));

		assert.equal(error.code, "busy");
		assert.match(error.message, /is attached by another program/u);
		assert.deepEqual(w.standIn.callsTo("Mount-DiskImage"), []);
		assert.deepEqual(w.standIn.read().attached, [w.image]);
	});

	test("stops with busy on a detach that fails, with what PowerShell said", async () => {
		const w = await detached();
		const attached = await attachImageReadOnly(w.image, "vhdx-ntfs", w.folder);
		w.standIn.update((model) => {
			model.fail["Dismount-DiskImage"] = "The device is not ready.";
		});

		const error = await rejection(attached.detach());

		assert.equal(error.code, "busy");
		assert.ok(error.message.includes("couldn't detach it again: The device is not ready."), error.message);
	});

	test("does nothing when stopped before it starts", async () => {
		const w = await detached();
		const stop = new AbortController();
		stop.abort();

		await assert.rejects(attachImageReadOnly(w.image, "vhdx-ntfs", w.folder, stop.signal), { name: "AbortError" });

		assert.equal(powershellRuns(w), 0);
	});

	test("finishes an attach it was stopped during, detaches it, then stops", async () => {
		const w = await detached();
		const stop = new AbortController();

		const attaching = attachImageReadOnly(w.image, "vhdx-ntfs", w.folder, stop.signal);
		stop.abort();

		await assert.rejects(attaching, { name: "AbortError" });
		assert.deepEqual(w.standIn.callsTo("Mount-DiskImage"), [[w.image, "Access=ReadOnly"]]);
		assert.deepEqual(w.standIn.read().attached, []);
		assert.deepEqual(folderPaths(w), [VOLUME]);
	});

	test.skipIf(process.platform === "linux")("has no read-only attach for Linux images elsewhere", async () => {
		const w = await detached();

		await assert.rejects(attachImageReadOnly(w.image, "xfs-raw", w.folder), {
			message: `Atomic has no read-only attach for "xfs-raw" images.`,
		});
		assert.equal(powershellRuns(w), 0);
	});
});

describe("giving a worktree image its disk identity", () => {
	function fixture(name: string): string {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "atomic-vhdx-assign-")));
		cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
		return writeVhdxFixture(join(dir, name));
	}

	test("gives every image of one chain the same identity, unlike the image's own and another chain's", async () => {
		const first = fixture("first.vhdx");
		const second = fixture("second.vhdx");
		const other = fixture("other.vhdx");
		const own = await readVhdxIdentity(first);

		await assignWorktreeImageIdentity({ imagePath: first, format: "vhdx-ntfs", chain: "chain-c" });
		await assignWorktreeImageIdentity({ imagePath: second, format: "vhdx-ntfs", chain: "chain-c" });
		await assignWorktreeImageIdentity({ imagePath: other, format: "vhdx-ntfs", chain: "chain-d" });

		const chainC = await readVhdxIdentity(first);
		assert.deepEqual(await readVhdxIdentity(second), chainC);
		assert.notEqual(chainC.diskGuid, own.diskGuid);
		assert.notEqual((await readVhdxIdentity(other)).diskGuid, chainC.diskGuid);
	});

	test("gives an image of no chain a fresh identity each time", async () => {
		const first = fixture("first.vhdx");
		const second = fixture("second.vhdx");
		const own = await readVhdxIdentity(first);

		await assignWorktreeImageIdentity({ imagePath: first, format: "vhdx-ntfs" });
		await assignWorktreeImageIdentity({ imagePath: second, format: "vhdx-ntfs" });

		const a = await readVhdxIdentity(first);
		const b = await readVhdxIdentity(second);
		assert.notEqual(a.diskGuid, own.diskGuid);
		assert.notEqual(a.diskGuid, b.diskGuid);
		assert.notEqual(a.virtualDiskId, b.virtualDiskId);
	});

	test("leaves images of other formats as they are", async () => {
		const image = fixture("image.img");
		const before = sha256(image);

		await assignWorktreeImageIdentity({ imagePath: image, format: "xfs-raw", chain: "chain-c" });
		await assignWorktreeImageIdentity({ imagePath: image, format: "apfs-sparseimage", chain: "chain-c" });

		assert.equal(sha256(image), before);
	});
});

controllerTest("the staged copy of a generation saved while its worktree was attached", () => {
	/**
	 * A staged copy as a restore or fork unpacks a generation a turn-end save read through a shadow copy of the attached
	 * image: its header names the log Windows was writing. diskpart's attach and detach leave the same copy with its log
	 * written in, unless `playsBack` is false.
	 */
	function stagedCopy(w: World, options: { readonly playsBack?: boolean } = {}): string {
		const staged = join(w.dir, "images", ".atomic-restore-stage-1.vhdx");
		writeVhdxFixture(staged);
		const playedBack = join(w.dir, "stage-played-back.vhdx");
		copyFileSync(staged, playedBack);
		markVhdxLogPending(staged, PENDING_LOG);
		if (options.playsBack !== false) {
			w.standIn.update((model) => {
				model.diskpartWritesSelected = playedBack;
			});
		}
		return staged;
	}

	test("has its log played back, then gets its chain's identity", async () => {
		const w = world();
		const staged = stagedCopy(w);
		const want = await identityOfChain(w, "chain-c");

		await assignWorktreeImageIdentity({ imagePath: staged, format: "vhdx-ntfs", chain: "chain-c" });

		const calls = w.standIn.callsTo("diskpart.exe");
		assert.equal(calls.length, 1);
		// diskpart plays back the copy moved aside under a name no clean-up removes; it is moved back after.
		assert.match(
			calls[0]![0]!,
			/^select vdisk file=".*\.atomic-kept-stage-[0-9a-f-]+\.vhdx" \| attach vdisk \| detach vdisk$/u,
		);
		assert.deepEqual(await readVhdxIdentity(staged), want);
		assert.deepEqual(
			readdirSync(dirname(staged)).filter((name) => name.startsWith(".atomic-kept-stage-")),
			[],
		);
	});

	test("refuses when diskpart fails, with one script that stops at its failed step", async () => {
		const w = world();
		const staged = stagedCopy(w);
		w.standIn.update((model) => {
			model.diskpartExit = 4;
		});

		const error = await rejection(
			assignWorktreeImageIdentity({ imagePath: staged, format: "vhdx-ntfs", chain: "chain-c" }),
		);

		assert.ok(isSnapshotError(error));
		assert.match(error.message, /its log is still there after diskpart/u);
		assert.equal(w.standIn.callsTo("diskpart.exe").length, 2, "played back once more before refusing");
		assert.ok(existsSync(staged), "the copy is back where the command's clean-up removes it");
	});

	test("plays the log back once more, as far apart as diskpart asks, when the first play-back didn't take", async () => {
		const w = world();
		const staged = stagedCopy(w);
		const want = await identityOfChain(w, "chain-c");
		lateTimer.spacedWaits.length = 0;
		w.standIn.update((model) => {
			// The first run leaves the log as it was; the second plays it back.
			model.diskpartWritesFromRun = 2;
		});

		await assignWorktreeImageIdentity({ imagePath: staged, format: "vhdx-ntfs", chain: "chain-c" });

		assert.equal(w.standIn.callsTo("diskpart.exe").length, 2);
		assert.deepEqual(lateTimer.spacedWaits, [15_000]);
		assert.deepEqual(await readVhdxIdentity(staged), want);
	});

	/** The copy a play-back moved aside under its kept name, in the staged copy's folder. */
	function keptCopies(staged: string): string[] {
		return readdirSync(dirname(staged))
			.filter((name) => name.startsWith(KEPT_STAGE_PREFIX))
			.map((name) => join(dirname(staged), name));
	}

	test("keeps the copy under its kept name, with no second play-back, when another program attaches it during the wait", async () => {
		const w = world();
		const staged = stagedCopy(w);
		w.standIn.update((model) => {
			model.diskpartWritesFromRun = 2;
		});
		lateTimer.duringSpacedWait = () => {
			const [kept] = keptCopies(staged);
			w.standIn.update((model) => {
				model.images[kept!] = 9;
				model.attached = [kept!];
			});
		};

		const error = await rejection(
			assignWorktreeImageIdentity({ imagePath: staged, format: "vhdx-ntfs", chain: "chain-c" }),
		);

		assert.ok(isSnapshotError(error));
		const [kept] = keptCopies(staged);
		assert.ok(kept !== undefined && error.message.includes(`Dismount-DiskImage -ImagePath '${kept}'`), error.message);
		assert.equal(w.standIn.callsTo("diskpart.exe").length, 1);
		assert.ok(!existsSync(staged), "nothing under the staging name for the command's clean-up");
	});

	test("a stop during the wait puts back a copy Windows still says is detached", async () => {
		const w = world();
		const staged = stagedCopy(w);
		const stop = new AbortController();
		w.standIn.update((model) => {
			model.diskpartWritesFromRun = 2;
		});
		lateTimer.duringSpacedWait = () => stop.abort(new Error("the restore stopped"));

		await assert.rejects(
			assignWorktreeImageIdentity({ imagePath: staged, format: "vhdx-ntfs", chain: "chain-c", signal: stop.signal }),
			/the restore stopped/u,
		);
		assert.equal(w.standIn.callsTo("diskpart.exe").length, 1);
		assert.ok(existsSync(staged));
		assert.deepEqual(keptCopies(staged), []);
	});

	test("a stop during the wait keeps a copy another program attached meanwhile under its kept name", async () => {
		const w = world();
		const staged = stagedCopy(w);
		const stop = new AbortController();
		w.standIn.update((model) => {
			model.diskpartWritesFromRun = 2;
		});
		lateTimer.duringSpacedWait = () => {
			const [kept] = keptCopies(staged);
			w.standIn.update((model) => {
				model.images[kept!] = 9;
				model.attached = [kept!];
			});
			stop.abort(new Error("the restore stopped"));
		};

		const error = await rejection(
			assignWorktreeImageIdentity({ imagePath: staged, format: "vhdx-ntfs", chain: "chain-c", signal: stop.signal }),
		);

		const [kept] = keptCopies(staged);
		assert.ok(kept !== undefined && error.message.includes(`Dismount-DiskImage -ImagePath '${kept}'`), error.message);
		assert.ok(!existsSync(staged));
	});

	test("keeps the copy under its kept name, with no second play-back, when Windows can't say after the wait whether it is attached", async () => {
		const w = world();
		const staged = stagedCopy(w);
		w.standIn.update((model) => {
			model.diskpartWritesFromRun = 2;
		});
		lateTimer.duringSpacedWait = () => {
			const [kept] = keptCopies(staged);
			w.standIn.update((model) => {
				model.fail["Get-DiskImage"] = "Access is denied.";
				model.heldOpen = [kept!];
			});
		};

		const error = await rejection(
			assignWorktreeImageIdentity({ imagePath: staged, format: "vhdx-ntfs", chain: "chain-c" }),
		);

		const [kept] = keptCopies(staged);
		assert.ok(kept !== undefined && error.message.includes(`Get-DiskImage -ImagePath '${kept}'`), error.message);
		assert.equal(w.standIn.callsTo("diskpart.exe").length, 1);
		assert.ok(!existsSync(staged));
	});

	test("refuses without a second play-back when the copy's identity changed during the wait", async () => {
		const w = world();
		const staged = stagedCopy(w);
		const changed = join(w.dir, "stage-other-identity.vhdx");
		writeVhdxFixture(changed);
		await assignWorktreeImageIdentity({ imagePath: changed, format: "vhdx-ntfs", chain: "chain-z" });
		markVhdxLogPending(changed, PENDING_LOG);
		lateTimer.spacedWaits.length = 0;
		w.standIn.update((model) => {
			model.diskpartWritesFromRun = 2;
		});
		lateTimer.duringSpacedWait = () => {
			const [kept] = keptCopies(staged);
			copyFileSync(changed, kept!);
		};

		const error = await rejection(
			assignWorktreeImageIdentity({ imagePath: staged, format: "vhdx-ntfs", chain: "chain-c" }),
		);

		assert.match(error.message, /its disk identity changed while diskpart attached it/u);
		assert.equal(w.standIn.callsTo("diskpart.exe").length, 1);
		assert.deepEqual(lateTimer.spacedWaits, [15_000]);
		assert.ok(existsSync(staged));
	});

	test("a second play-back in a shell that is no longer elevated puts back the copy Windows says is detached", async () => {
		const w = world();
		const staged = stagedCopy(w);
		w.standIn.update((model) => {
			model.diskpartWritesFromRun = 2;
		});
		lateTimer.duringSpacedWait = () => {
			w.standIn.update((model) => {
				model.admin = false;
			});
		};

		const error = await rejection(
			assignWorktreeImageIdentity({ imagePath: staged, format: "vhdx-ntfs", chain: "chain-c" }),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "privileges");
		assert.equal(w.standIn.callsTo("diskpart.exe").length, 1);
		assert.ok(existsSync(staged));
		assert.deepEqual(keptCopies(staged), []);
	});

	test("refuses without a second play-back when the first left its log but changed the copy's identity", async () => {
		const w = world();
		const staged = stagedCopy(w, { playsBack: false });
		const changed = join(w.dir, "stage-other-identity.vhdx");
		writeVhdxFixture(changed);
		await assignWorktreeImageIdentity({ imagePath: changed, format: "vhdx-ntfs", chain: "chain-z" });
		markVhdxLogPending(changed, PENDING_LOG);
		lateTimer.spacedWaits.length = 0;
		w.standIn.update((model) => {
			model.diskpartWritesSelected = changed;
		});

		const error = await rejection(
			assignWorktreeImageIdentity({ imagePath: staged, format: "vhdx-ntfs", chain: "chain-c" }),
		);

		assert.match(error.message, /its disk identity changed while diskpart attached it/u);
		assert.equal(w.standIn.callsTo("diskpart.exe").length, 1);
		assert.deepEqual(lateTimer.spacedWaits, []);
		assert.ok(existsSync(staged));
	});

	test("quotes what diskpart said after its banner when the log is still there", async () => {
		const w = world();
		const staged = stagedCopy(w, { playsBack: false });
		w.standIn.update((model) => {
			model.diskpartOutput =
				"Microsoft DiskPart version 10.0.26100.1150\nCopyright (C) Microsoft Corporation.\nOn computer: T\nDiskPart has encountered an error: The device is not ready.";
		});

		const error = await rejection(
			assignWorktreeImageIdentity({ imagePath: staged, format: "vhdx-ntfs", chain: "chain-c" }),
		);

		assert.match(error.message, /after diskpart \(DiskPart has encountered an error: The device is not ready\.\)/u);
		assert.doesNotMatch(error.message, /Microsoft DiskPart version/u);
	});

	test("puts the copy back, with nothing left under the kept name, when the shell isn't elevated", async () => {
		const w = world();
		const staged = stagedCopy(w);
		w.standIn.update((model) => {
			model.admin = false;
		});

		const error = await rejection(
			assignWorktreeImageIdentity({ imagePath: staged, format: "vhdx-ntfs", chain: "chain-c" }),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "privileges");
		assert.ok(existsSync(staged));
		assert.deepEqual(
			readdirSync(dirname(staged)).filter((name) => name.startsWith(KEPT_STAGE_PREFIX)),
			[],
		);
	});

	test("plays nothing back in a copy Windows says is attached already", async () => {
		const w = world();
		const staged = stagedCopy(w);
		w.standIn.update((model) => {
			model.images[staged] = 9;
			model.attached = [staged];
		});

		const error = await rejection(
			assignWorktreeImageIdentity({ imagePath: staged, format: "vhdx-ntfs", chain: "chain-c" }),
		);

		assert.ok(isSnapshotError(error));
		assert.match(error.message, /Windows says the copy is attached already/u);
		assert.deepEqual(w.standIn.callsTo("diskpart.exe"), []);
		assert.deepEqual(w.standIn.read().attached, [staged], "the attachment is left as it was");
	});

	test("keeps the copy and says how to detach it when it is still attached after diskpart", async () => {
		const w = world();
		const staged = stagedCopy(w);
		w.standIn.update((model) => {
			model.diskpartLeavesSelectedAttached = true;
		});

		const error = await rejection(
			assignWorktreeImageIdentity({ imagePath: staged, format: "vhdx-ntfs", chain: "chain-c" }),
		);

		assert.ok(isSnapshotError(error));
		const kept = /Dismount-DiskImage -ImagePath '([^']*\.atomic-kept-stage-[0-9a-f-]+\.vhdx)'/u.exec(
			error.message,
		)?.[1];
		assert.ok(kept !== undefined, error.message);
		assert.ok(existsSync(kept), "the copy is kept where the message says, under a name no clean-up removes");
		assert.ok(!existsSync(staged), "nothing is left under the staging name for the command's clean-up");
		assert.doesNotMatch(error.message, /Nothing was mounted|administrator shell/u);
		assert.equal(w.standIn.callsTo("diskpart.exe").length, 1);
	});

	test("runs no diskpart when the copy can't be moved aside first", async () => {
		const w = world();
		const staged = stagedCopy(w);
		chmodSync(dirname(staged), 0o500);
		cleanups.push(() => chmodSync(dirname(staged), 0o700));

		const error = await rejection(
			assignWorktreeImageIdentity({ imagePath: staged, format: "vhdx-ntfs", chain: "chain-c" }),
		);

		assert.ok(isSnapshotError(error));
		assert.match(error.message, /it couldn't be moved aside before the play-back/u);
		assert.deepEqual(w.standIn.callsTo("diskpart.exe"), []);
		assert.ok(existsSync(staged));
	});

	test("plays nothing back in a copy whose folder another account can change", async () => {
		const w = world();
		const staged = stagedCopy(w);
		chmodSync(dirname(staged), 0o777);

		const error = await rejection(
			assignWorktreeImageIdentity({ imagePath: staged, format: "vhdx-ntfs", chain: "chain-c" }),
		);

		assert.ok(isSnapshotError(error));
		assert.match(error.message, /Atomic plays a copy's log back only in a folder no other account can change/u);
		assert.deepEqual(w.standIn.callsTo("diskpart.exe"), []);
	});

	test("starts no play-back when the command was stopped before it", async () => {
		const w = world();
		const staged = stagedCopy(w);
		const stop = new AbortController();
		stop.abort(new Error("the restore stopped"));

		await assert.rejects(
			assignWorktreeImageIdentity({ imagePath: staged, format: "vhdx-ntfs", chain: "chain-c", signal: stop.signal }),
			/the restore stopped/u,
		);
		assert.deepEqual(w.standIn.callsTo("diskpart.exe"), []);
	});

	test("refuses, without sending anyone to the staged copy, when its log can't be played back", async () => {
		const w = world();
		const staged = stagedCopy(w, { playsBack: false });
		const before = sha256(staged);

		const error = await rejection(
			assignWorktreeImageIdentity({ imagePath: staged, format: "vhdx-ntfs", chain: "chain-c" }),
		);

		assert.ok(isSnapshotError(error));
		assert.equal(error.code, "io");
		assert.match(error.message, /still holds changes in its VHDX log/u);
		assert.match(error.message, /its log is still there after diskpart/u);
		assert.match(error.message, /No worktree folder changed; run the command again\./u);
		assert.ok(!error.message.includes(staged), error.message);
		assert.doesNotMatch(error.message, /select vdisk|Mount-DiskImage|Dismount-DiskImage/u);
		assert.equal(sha256(staged), before, "its identity is left as it was");
	});
});

describe("the image paths diskpart's commands name exactly", () => {
	test("a Windows path on a drive or a server share, in printable ASCII", () => {
		for (const path of ["C:\\Users\\dev\\images\\wt-1\\worktree.vhdx", "\\\\server\\share\\images\\worktree.vhdx"]) {
			assert.equal(diskpartCanName(path, "win32"), true, path);
		}
	});

	test("no path relative to a drive or the current drive, with a quote, a line break or a character beyond ASCII", () => {
		for (const path of [
			"\\images\\worktree.vhdx",
			"C:images\\worktree.vhdx",
			"images\\worktree.vhdx",
			"\\\\server\\worktree.vhdx",
			'C:\\im"ages\\worktree.vhdx',
			"C:\\images\\worktree.vhdx\nattach vdisk",
			"C:\\Users\\José\\worktree.vhdx",
			"C:\\Users\\田中\\worktree.vhdx",
		]) {
			assert.equal(diskpartCanName(path, "win32"), false, JSON.stringify(path));
		}
	});
});

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

controllerTest("detaching the read-only copy a killed restore left attached, on Windows", () => {
	test("a copy whose folder and image path hold typographic apostrophes is checked and detached by that path", async () => {
		const w = world();
		// PowerShell reads U+2018 to U+201B as quote marks, as it reads '.
		const copy = join(w.dir, "O\u2019Brien\u2018s \u201acopy\u201b it's");
		const folder = join(copy, "files");
		mkdirSync(folder, { recursive: true });
		const image = join(copy, "generation.vhdx");
		copyFileSync(w.image, image);
		w.standIn.update((model) => {
			knowImage(model, image, "{P3}", { folder });
			const disk = model.disks.find((each) => each.Number === 3);
			assert.ok(disk);
			disk.IsReadOnly = true;
		});

		assert.equal(await detachLeftoverReadOnlyCopy(folder, image, "vhdx-ntfs"), true);

		const looked = w.standIn.callsTo("Get-DiskImage");
		assert.ok(looked.length > 0);
		assert.deepEqual(new Set(looked.map(([path]) => path)), new Set([image]));
		assert.deepEqual(w.standIn.callsTo("Remove-PartitionAccessPath"), [["3", "2", `${folder}\\`]]);
		assert.deepEqual(w.standIn.callsTo("Dismount-DiskImage"), [[image]]);
		assert.deepEqual(w.standIn.read().attached, []);
	});
});
