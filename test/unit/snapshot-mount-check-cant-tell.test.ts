import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it, vi } from "vitest";
import {
	imageExtensionForFormat,
	platformImageFormat,
	quoteShellWord,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import { tempOwnerName } from "../../packages/coding-agent/src/core/snapshots/markers.js";
import { checkSnapshotMounting } from "../../packages/coding-agent/src/core/snapshots/mount-check.js";
import type { SnapshotMountController } from "../../packages/coding-agent/src/core/snapshots/types.js";

const hooks = vi.hoisted(() => ({
	readWindowsAttachment: undefined as
		| ((
				imagePath: string,
				mountPoint: string,
		  ) => Promise<{ readonly folderMounted: boolean | undefined; readonly devices: readonly string[] | undefined }>)
		| undefined,
	defaultController: undefined as SnapshotMountController | undefined,
}));

vi.mock("../../packages/coding-agent/src/core/snapshots/image-platform.js", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/image-platform.js")>();
	return {
		...real,
		readWindowsAttachment: (imagePath: string, mountPoint: string) =>
			hooks.readWindowsAttachment
				? hooks.readWindowsAttachment(imagePath, mountPoint)
				: real.readWindowsAttachment(imagePath, mountPoint),
		resolveMountController: (options: Parameters<typeof real.resolveMountController>[0]) =>
			options.mountController === undefined && hooks.defaultController !== undefined
				? hooks.defaultController
				: real.resolveMountController(options),
	};
});

function cleanController(): SnapshotMountController {
	return {
		async createImage({ imagePath }) {
			writeFileSync(imagePath, "image");
		},
		async mount() {},
		async unmount() {},
		async isMounted() {
			return false;
		},
		async attachedDevices() {
			return [];
		},
	};
}

describe.skipIf(process.platform === "win32")("mount check uncertainty wording", () => {
	const dirs: string[] = [];
	afterEach(() => {
		hooks.readWindowsAttachment = undefined;
		hooks.defaultController = undefined;
		while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
	});
	function imageDir(): string {
		const root = mkdtempSync(join(tmpdir(), "atomic-mount-check-cant-tell-"));
		dirs.push(root);
		return join(root, "images");
	}
	const leftovers = (dir: string) => readdirSync(dir).filter((name) => name.startsWith(".atomic-mount-check-"));

	it("says 'is still mounted' when the folder is on another device, and 'may still be mounted' when it can't be read", async () => {
		for (const kind of ["other-device", "unreadable"] as const) {
			const dir = imageDir();
			const controller: SnapshotMountController = {
				...cleanController(),
				async mount({ mountPoint }) {
					rmdirSync(mountPoint);
					symlinkSync(kind === "other-device" ? "/dev" : mountPoint, mountPoint);
				},
			};
			const result = await checkSnapshotMounting({ imageDir: dir, mountController: controller });
			assert.equal(result.ok, false, kind);
			assert.equal(result.code, "io", kind);
			assert.equal(leftovers(dir).length, 1, kind);
			const folder = join(dir, leftovers(dir)[0]!);
			const mnt = join(folder, "mnt");
			const expectedPrefix =
				kind === "other-device"
					? `Atomic can't detach worktree images here: the test image stayed in use after it was detached. The test image is still mounted at "${mnt}", so Atomic left "${folder}" as it is. `
					: `Atomic can't tell whether worktree images detach here. The test image may still be mounted at "${mnt}" (Atomic couldn't read the folder), so Atomic left "${folder}" as it is. `;
			assert.ok(result.message.startsWith(expectedPrefix), result.message);
			if (kind === "unreadable") {
				assert.doesNotMatch(result.message, /is still mounted/u);
			}
		}
	});

	it("says 'may still be mounted' with the controller reason when isMounted rejects or throws synchronously, for own check and earlier leftovers", async () => {
		for (const mode of ["reject", "sync-throw"] as const) {
			const dir = imageDir();
			const failingIsMounted: SnapshotMountController = {
				...cleanController(),
				isMounted() {
					if (mode === "sync-throw") throw new Error("synchronous mount-table failure");
					return Promise.reject(new Error("cannot inspect mount table"));
				},
			};

			const own = await checkSnapshotMounting({ imageDir: dir, mountController: failingIsMounted });
			assert.equal(own.ok, false, mode);
			assert.equal(own.code, "io", mode);
			assert.equal(leftovers(dir).length, 1, mode);
			const ownFolder = join(dir, leftovers(dir)[0]!);
			const ownMnt = join(ownFolder, "mnt");
			assert.ok(
				own.message.startsWith(
					`Atomic can't tell whether worktree images detach here. The test image may still be mounted at "${ownMnt}" (Atomic couldn't ask the mount controller whether it is), so Atomic left "${ownFolder}" as it is. `,
				),
				`${mode}: ${own.message}`,
			);
			assert.doesNotMatch(own.message, /is still mounted/u, mode);
		}

		const syncAttachedDir = imageDir();
		const syncAttachedThrows: SnapshotMountController = {
			...cleanController(),
			attachedDevices() {
				throw new Error("synchronous device-list failure");
			},
		};
		const unknownDevices = await checkSnapshotMounting({
			imageDir: syncAttachedDir,
			mountController: syncAttachedThrows,
		});
		assert.equal(unknownDevices.ok, false);
		assert.equal(unknownDevices.code, "io");
		assert.equal(leftovers(syncAttachedDir).length, 1);
		assert.ok(
			unknownDevices.message.startsWith(
				"Atomic can't tell whether worktree images detach here. The test image may still be attached (Atomic couldn't tell), so Atomic left ",
			),
			unknownDevices.message,
		);

		const earlierDir = imageDir();
		mkdirSync(earlierDir, { recursive: true, mode: 0o700 });
		const tag = (await tempOwnerName()).split("-")[1];
		const earlier = join(earlierDir, `.atomic-mount-check-999999991-${tag}-prev`);
		const earlierMnt = join(earlier, "mnt");
		mkdirSync(earlierMnt, { recursive: true });
		writeFileSync(join(earlier, `test${imageExtensionForFormat(platformImageFormat())}`), "image");

		let checkedEarlier = false;
		const failsOnEarlier: SnapshotMountController = {
			...cleanController(),
			async isMounted(mountPoint) {
				if (mountPoint === earlierMnt) {
					checkedEarlier = true;
					throw new Error("mount table unavailable");
				}
				return false;
			},
		};
		const swept = await checkSnapshotMounting({ imageDir: earlierDir, mountController: failsOnEarlier });
		assert.equal(checkedEarlier, true);
		assert.equal(swept.ok, true);
		assert.equal(existsSync(earlier), true);
		assert.ok(
			swept.message.includes(
				`A test image an earlier check left may still be mounted at "${earlierMnt}" (Atomic couldn't ask the mount controller whether it is), so Atomic left "${earlier}" as it is. `,
			),
			swept.message,
		);
		assert.doesNotMatch(swept.message, /is still mounted/u);
	});

	it("names a confirmed attached device and gives safe image-specific recovery commands when the mount folder is uncertain", async () => {
		const dir = imageDir();
		const device = "/dev/loop 42";
		const controller: SnapshotMountController = {
			...cleanController(),
			async isMounted() {
				throw new Error("mount table unavailable");
			},
			async attachedDevices() {
				return [device];
			},
		};

		const result = await checkSnapshotMounting({ imageDir: dir, mountController: controller });
		assert.equal(result.ok, false);
		assert.equal(result.code, "io");
		assert.equal(leftovers(dir).length, 1);
		const folder = join(dir, leftovers(dir)[0]!);
		const mnt = join(folder, "mnt");
		const imagePath = join(folder, `test${imageExtensionForFormat(platformImageFormat())}`);
		const expectedPrefix = `Atomic can't detach worktree images here: the test image stayed in use after it was detached. The test image is still attached as ${device} and may still be mounted at "${mnt}" (Atomic couldn't ask the mount controller whether it is), so Atomic left "${folder}" as it is. `;
		assert.ok(result.message.startsWith(expectedPrefix), result.message);
		assert.doesNotMatch(result.message, /is still mounted/u);
		if (process.platform === "darwin") {
			assert.ok(result.message.includes("Confirm in `hdiutil info`"), result.message);
			assert.ok(result.message.includes(`hdiutil detach ${quoteShellWord(device)}`), result.message);
			assert.ok(!result.message.includes(`hdiutil detach ${quoteShellWord(mnt)}`), result.message);
		} else {
			assert.ok(result.message.includes(`losetup -j ${quoteShellWord(imagePath)}`), result.message);
			assert.ok(
				result.message.includes(`findmnt --mountpoint ${quoteShellWord(mnt)} --source ${quoteShellWord(device)}`),
				result.message,
			);
			assert.ok(result.message.includes(`umount ${quoteShellWord(mnt)}`), result.message);
			assert.ok(result.message.includes(`losetup -d ${quoteShellWord(device)}`), result.message);
		}
	});
});

describe.skipIf(process.platform !== "win32")("mount check uncertainty wording on Windows", () => {
	const roots: string[] = [];
	afterEach(() => {
		hooks.readWindowsAttachment = undefined;
		hooks.defaultController = undefined;
		while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
	});

	it("says 'may still be mounted' with the Windows reason when the Windows attachment probe cannot answer", async () => {
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "atomic-mount-check-win-cant-tell-")));
		roots.push(root);
		const dir = join(root, "images");
		mkdirSync(dir);
		const tag = (await tempOwnerName()).split("-")[1];
		const withFolder = join(dir, `.atomic-mount-check-999999990-${tag}-a`);
		const withFolderMnt = join(withFolder, "mnt");
		const withFolderImage = join(withFolder, "test.vhdx");
		mkdirSync(withFolderMnt, { recursive: true });
		const withoutFolder = join(dir, `.atomic-mount-check-999999990-${tag}-b`);
		const withoutFolderImage = join(withoutFolder, "test.vhdx");
		mkdirSync(withoutFolder, { recursive: true });

		hooks.readWindowsAttachment = async () => ({ folderMounted: undefined, devices: undefined });
		hooks.defaultController = cleanController();

		const result = await checkSnapshotMounting({ imageDir: dir });
		assert.equal(result.ok, false);
		assert.equal(result.code, "io");
		const ownFolders = readdirSync(dir).filter(
			(name) =>
				name.startsWith(".atomic-mount-check-") &&
				name !== `.atomic-mount-check-999999990-${tag}-a` &&
				name !== `.atomic-mount-check-999999990-${tag}-b`,
		);
		assert.equal(ownFolders.length, 1);
		const ownFolder = join(dir, ownFolders[0]!);
		const ownMnt = join(ownFolder, "mnt");
		const ownImage = join(ownFolder, "test.vhdx");

		assert.ok(
			result.message.startsWith(
				`Atomic can't tell whether worktree images detach here. The test image may still be mounted at "${ownMnt}" (Atomic couldn't ask Windows whether it is), so Atomic left "${ownFolder}" as it is. Detach it with \`Dismount-DiskImage -ImagePath ${quoteShellWord(ownImage, "win32")}\`; the next check removes the folder.`,
			),
			result.message,
		);
		assert.ok(
			result.message.includes(
				`A test image an earlier check left may still be mounted at "${withFolderMnt}" (Atomic couldn't ask Windows whether it is), so Atomic left "${withFolder}" as it is. Detach it with \`Dismount-DiskImage -ImagePath ${quoteShellWord(withFolderImage, "win32")}\`; the next check removes the folder.`,
			),
			result.message,
		);
		assert.ok(
			result.message.includes(
				`A test image an earlier check left may still be attached (Atomic couldn't tell), so Atomic left "${withoutFolder}" as it is. Check with \`Get-DiskImage -ImagePath ${quoteShellWord(withoutFolderImage, "win32")}\` and detach it with \`Dismount-DiskImage -ImagePath ${quoteShellWord(withoutFolderImage, "win32")}\`; the next check removes the folder.`,
			),
			result.message,
		);
		assert.doesNotMatch(result.message, /is still mounted/u);
		assert.ok(existsSync(ownFolder) && existsSync(withFolder) && existsSync(withoutFolder));
	});

	it("names a confirmed Windows attached image when the folder state is uncertain", async () => {
		const root = realpathSync.native(mkdtempSync(join(tmpdir(), "atomic-mount-check-win-attached-")));
		roots.push(root);
		const dir = join(root, "images");
		mkdirSync(dir);

		hooks.readWindowsAttachment = async (imagePath) => ({ folderMounted: undefined, devices: [imagePath] });
		hooks.defaultController = cleanController();

		const result = await checkSnapshotMounting({ imageDir: dir });
		assert.equal(result.ok, false);
		assert.equal(result.code, "io");
		const ownFolders = readdirSync(dir).filter((name) => name.startsWith(".atomic-mount-check-"));
		assert.equal(ownFolders.length, 1);
		const ownFolder = join(dir, ownFolders[0]!);
		const ownMnt = join(ownFolder, "mnt");
		const ownImage = join(ownFolder, "test.vhdx");

		assert.equal(
			result.message,
			`Atomic can't detach worktree images here: the test image stayed in use after it was detached. The test image is still attached as ${ownImage} and may still be mounted at "${ownMnt}" (Atomic couldn't ask Windows whether it is), so Atomic left "${ownFolder}" as it is. Detach it with \`Dismount-DiskImage -ImagePath ${quoteShellWord(ownImage, "win32")}\`; the next check removes the folder.`,
		);
		assert.doesNotMatch(result.message, /is still mounted/u);
	});
});
