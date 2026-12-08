import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statfsSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	initSnapshotWorktree,
	prepareSnapshotBase,
	restoreSnapshot,
	SnapshotError,
	type SnapshotMountController,
	saveSnapshot,
	snapshotHead,
} from "@bastani/atomic";
import { afterEach, describe, test, vi } from "vitest";
import { detachedImageShowsListing } from "../../packages/coding-agent/src/core/snapshots/detached-image.js";
import {
	assertUnmountedFolder,
	assignWorktreeImageIdentity,
	attachedDiskImages,
	attachImageReadOnly,
	type BuiltInCheckpointContext,
	checkWindowsImageAttachmentState,
	cloneImageReflinkOrCopy,
	detachCopyCommand,
	detachLeftoverReadOnlyCopy,
	inspectCopyCommand,
	LeftoverCopyRefusal,
	quoteShellWord,
	readBackingFileStamp,
	windowsAttachmentScript,
	windowsCreateImageScript,
	windowsMountImageScript,
	windowsPrepareMountPointScript,
	windowsReadOnlyCheckSessionScript,
	windowsReclaimReadOnlyCheckScript,
	windowsUnmountImageScript,
	windowsVerifyMountScript,
	withQuiescedImage,
} from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	createDefaultMountController,
	platformImageFormat,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import {
	CHECKPOINT_BINDING_FILENAME,
	readChainMarker,
	readRestoreMarker,
	resolveWorktreeStateDir,
	tempOwnerTag,
} from "../../packages/coding-agent/src/core/snapshots/markers.js";
import { windowsPowerShellEnvironment } from "../../packages/coding-agent/src/utils/windows-powershell.ts";

/** Set to make the source build's listing comparison answer without a real mounted volume behind it. */
const listingMatches = vi.hoisted(() => ({ value: undefined as boolean | undefined }));

vi.mock("../../packages/coding-agent/src/core/snapshots/worktree-changes.js", async (importOriginal) => {
	const real =
		await importOriginal<typeof import("../../packages/coding-agent/src/core/snapshots/worktree-changes.js")>();
	return {
		...real,
		worktreeMatchesRecordedListing: async (...args: Parameters<typeof real.worktreeMatchesRecordedListing>) =>
			listingMatches.value ?? (await real.worktreeMatchesRecordedListing(...args)),
	};
});

import { readListingBeforeMount } from "../../packages/coding-agent/src/core/snapshots/image-listing.js";
import { chainVhdxIdentity, readVhdxIdentity } from "../../packages/coding-agent/src/core/snapshots/vhdx-identity.js";

/**
 * How long a case that creates, attaches, saves and restores real worktree images may take: each runs the platform's
 * own image tools and Git several times over.
 */
const REAL_IMAGE_TEST_TIMEOUT_MS = 300_000;

const tempDirs: string[] = [];
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()!().catch(() => {});
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
	const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

function git(cwd: string, env: NodeJS.ProcessEnv, args: readonly string[], input?: string): string {
	const res = spawnSync("git", args, { cwd, env, encoding: "utf8", input });
	if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
	return res.stdout.trim();
}

/** A bare repository whose one commit holds `files` at the root, written with plumbing so any host can hold it. */
function makeRepo(root: string, files: readonly string[]): { readonly url: string; readonly env: NodeJS.ProcessEnv } {
	const globalConfig = join(root, "gitconfig");
	writeFileSync(
		globalConfig,
		"[user]\n\tname = Fixture\n\temail = fixture@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgSign = false\n",
	);
	const env = { ...process.env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1", HOME: root };
	const bare = join(root, "repo.git");
	git(root, env, ["init", "-q", "--bare", bare]);
	const entries = files.map((name) => {
		const blob = git(bare, env, ["hash-object", "-w", "--stdin"], `${name}\n`);
		return `100644 blob ${blob}\t${name}`;
	});
	const tree = git(bare, env, ["mktree"], `${entries.join("\n")}\n`);
	const commit = git(bare, env, ["commit-tree", tree, "-m", "files"]);
	git(bare, env, ["update-ref", "refs/heads/main", commit]);
	git(bare, env, ["symbolic-ref", "HEAD", "refs/heads/main"]);
	return { url: pathToFileURL(bare).href, env };
}

function snapshotSettings(root: string, mountController?: SnapshotMountController) {
	const storeDir = join(root, "store");
	mkdirSync(storeDir, { recursive: true });
	return {
		on: true,
		storage: pathToFileURL(storeDir).href,
		baseCacheDir: join(root, "bases"),
		imageDir: join(root, "images"),
		imageSizeBytes: 256 * 1024 * 1024,
		...(mountController ? { mountController } : {}),
	};
}

function unmountLater(imagePath: string, mountPoint: string): void {
	cleanups.push(async () => {
		await createDefaultMountController().unmount({ imagePath, mountPoint, format: platformImageFormat() });
	});
}

/**
 * Creates a base from a repository, a worktree from it, edits a file, saves it as a session that ends does (detaching
 * the worktree), and restores it into a second folder, as on another machine. Returns the restored folder. Windows
 * refuses to attach two worktrees of one chain at once, so the first is detached before the second is restored.
 */
async function baseSaveRestoreRoundTrip(root: string, files: readonly string[]): Promise<string> {
	const repo = makeRepo(root, files);
	const snapshots = snapshotSettings(root);
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { recursive: true });
	const prepared = await prepareSnapshotBase({ repoUrl: repo.url, snapshots, agentDir, env: repo.env });
	const worktree = join(root, "worktree");
	const init = await initSnapshotWorktree({
		cwd: worktree,
		baseId: prepared.base.baseId,
		snapshots,
		agentDir,
		env: repo.env,
	});
	unmountLater(init.imagePath, worktree);
	assert.equal(git(worktree, repo.env, ["status", "--porcelain", "--untracked-files=all"]), "");
	writeFileSync(join(worktree, "package.json"), '{ "edited": true }\n');

	const saved = await saveSnapshot({
		cwd: worktree,
		chain: init.chain,
		reason: "release",
		snapshots,
		agentDir,
		env: {},
	});
	assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);

	const restoredDir = join(root, "restored");
	const restored = await restoreSnapshot({ cwd: restoredDir, chain: init.chain, snapshots, agentDir, env: {} });
	assert.equal(restored.status, "restored", JSON.stringify(restored));
	if (restored.status === "restored") unmountLater(restored.imagePath, restoredDir);
	assert.equal(readFileSync(join(restoredDir, "package.json"), "utf8"), '{ "edited": true }\n');
	assert.equal(git(restoredDir, repo.env, ["status", "--porcelain"]), "M package.json");
	assert.equal(
		realpathSync.native(git(restoredDir, repo.env, ["rev-parse", "--show-toplevel"])),
		realpathSync.native(restoredDir),
	);
	return restoredDir;
}

function isElevatedWindows(): boolean {
	return process.platform === "win32" && spawnSync("net", ["session"], { stdio: "ignore" }).status === 0;
}

function findPowerShell(): string | undefined {
	for (const candidate of process.platform === "win32" ? ["powershell.exe", "pwsh"] : ["pwsh"]) {
		if (spawnSync(candidate, ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore" }).status === 0)
			return candidate;
	}
	return undefined;
}

/** A sparse image file with a few non-zero blocks, standing in for a formatted disk image. */
function writeSparseImage(path: string, sizeBytes: number): void {
	const fd = openSync(path, "w");
	try {
		writeSync(fd, Buffer.alloc(4096, 0x11), 0, 4096, 0);
		writeSync(fd, Buffer.from("END!"), 0, 4, sizeBytes - 4);
	} finally {
		closeSync(fd);
	}
}

function writeBlock(path: string, offset: number, fill: number): void {
	const fd = openSync(path, "r+");
	try {
		writeSync(fd, Buffer.alloc(4096, fill), 0, 4096, offset);
	} finally {
		closeSync(fd);
	}
}

describe("read-only copies a killed restore left attached", () => {
	test("hdiutil's list of attached images gives each image's devices and the folders its volumes are mounted at", () => {
		const plist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>framework</key><string>671</string><key>images</key><array>
<dict><key>autodiskmount</key><true/><key>image-path</key><string>/private/var/a/target/generation.sparseimage</string>
<key>system-entities</key><array>
<dict><key>content-hint</key><string>GUID_partition_scheme</string><key>dev-entry</key><string>/dev/disk7</string></dict>
<dict><key>dev-entry</key><string>/dev/disk7s1</string><key>mount-point</key><string>/private/var/a/target/files</string></dict>
</array></dict>
<dict><key>image-path</key><string>/Users/me/R&amp;D &lt;copy&gt; &quot;new&quot; it&apos;s.dmg</string><key>system-entities</key><array>
<dict><key>dev-entry</key><string>/dev/disk8</string></dict></array></dict>
</array></dict></plist>`;

		assert.deepEqual(attachedDiskImages(plist), [
			{
				imagePath: "/private/var/a/target/generation.sparseimage",
				devices: ["/dev/disk7", "/dev/disk7s1"],
				mountPoints: ["/private/var/a/target/files"],
			},
			{ imagePath: `/Users/me/R&D <copy> "new" it's.dmg`, devices: ["/dev/disk8"], mountPoints: [] },
		]);
	});

	test("the command that detaches a copy Atomic left attached is each system's own", () => {
		assert.equal(
			detachCopyCommand("/state/copy/files", "/state/copy/generation.sparseimage", "darwin"),
			"hdiutil detach /state/copy/files",
		);
		assert.equal(
			detachCopyCommand("C:\\state\\copy\\files", "C:\\state\\copy\\generation.vhdx", "win32"),
			"Dismount-DiskImage -ImagePath C:\\state\\copy\\generation.vhdx",
		);
		assert.equal(
			detachCopyCommand("/state/my copy/files", "/state/my copy/generation.img", "linux"),
			"sudo umount '/state/my copy/files'",
		);
	});

	test("the command to look at what a refused leftover copy's folder holds changes nothing, on each system", () => {
		assert.equal(
			inspectCopyCommand("/state/copy/files", "/state/copy/generation.sparseimage", "darwin"),
			"hdiutil info",
		);
		assert.equal(
			inspectCopyCommand("C:\\state\\copy\\files", "C:\\state\\copy\\generation.vhdx", "win32"),
			"Get-DiskImage -ImagePath C:\\state\\copy\\generation.vhdx | Get-Disk",
		);
		assert.equal(
			inspectCopyCommand("/state/my copy/files", "/state/my copy/generation.img", "linux"),
			"findmnt '/state/my copy/files'",
		);
	});

	test("hdiutil's list says whether each image is attached writable, when its entry does", () => {
		const plist = `<plist version="1.0"><dict><key>images</key><array>
<dict><key>image-path</key><string>/a.sparseimage</string><key>system-entities</key><array></array><key>writeable</key><false/></dict>
<dict><key>image-path</key><string>/b.sparseimage</string><key>system-entities</key><array></array><key>writeable</key><true/></dict>
<dict><key>image-path</key><string>/c.sparseimage</string><key>system-entities</key><array></array></dict>
</array></dict></plist>`;

		assert.deepEqual(
			attachedDiskImages(plist)?.map((image) => [image.imagePath, image.writeable]),
			[
				["/a.sparseimage", false],
				["/b.sparseimage", true],
				["/c.sparseimage", undefined],
			],
		);
	});

	test("hdiutil's list is read entry by entry: what an image's entry says is its own, spaces around values and all", () => {
		const plist = `<plist><dict><key>images</key><array>
<dict><key>system-entities</key><array></array><key>writeable</key><false/><key>image-path</key><string>/a.sparseimage</string></dict>
<dict><key>image-path</key>
	<string>/private/var/b/saved/generation.sparseimage</string>
<key>system-entities</key><array>
<dict><key>dev-entry</key>
	<string>/dev/disk10</string><key>mount-point</key>
	<string>/private/var/b/saved/files</string></dict></array></dict>
<dict><key>image-alias</key><data>
	AAEC
	Aw==
	</data><key>image-path</key><string>/c.sparseimage</string><key>since</key><date>2026-12-07T13:00:00Z</date><key>writeable</key><true/></dict>
</array></dict></plist>`;

		assert.deepEqual(attachedDiskImages(plist), [
			{ imagePath: "/a.sparseimage", devices: [], mountPoints: [], writeable: false },
			{
				imagePath: "/private/var/b/saved/generation.sparseimage",
				devices: ["/dev/disk10"],
				mountPoints: ["/private/var/b/saved/files"],
			},
			{ imagePath: "/c.sparseimage", devices: [], mountPoints: [], writeable: true },
		]);
		assert.deepEqual(attachedDiskImages("<plist><dict><key>images</key><array/></dict></plist>"), []);
	});

	test("a listing hdiutil gives that can't be read in whole is no list of images", () => {
		const listing = (entries: string) => `<plist><dict><key>images</key><array>${entries}</array></dict></plist>`;
		const ours = "<dict><key>image-path</key><string>/a.sparseimage</string></dict>";

		for (const [what, plist] of [
			["a later entry that doesn't name its file", listing(`${ours}<dict><key>writeable</key><false/></dict>`)],
			["an entry whose path isn't text", listing("<dict><key>image-path</key><integer>7</integer></dict>")],
			["an entry whose path is data", listing("<dict><key>image-path</key><data>L2E=</data></dict>")],
			[
				"a mount point that is a date",
				listing(
					"<dict><key>image-path</key><string>/a</string><key>system-entities</key><array><dict><key>mount-point</key><date>2026-12-07T13:00:00Z</date></dict></array></dict>",
				),
			],
			[
				"a data that isn't base64",
				listing(
					"<dict><key>image-path</key><string>/a</string><key>image-alias</key><data>not base64!</data></dict>",
				),
			],
			[
				"a writeable that isn't true or false",
				listing("<dict><key>image-path</key><string>/a</string><key>writeable</key><string>false</string></dict>"),
			],
			[
				"a device that isn't text",
				listing(
					"<dict><key>image-path</key><string>/a</string><key>system-entities</key><array><dict><key>dev-entry</key><integer>9</integer></dict></array></dict>",
				),
			],
			["an entry that isn't a dictionary", listing("<string>/a.sparseimage</string>")],
			["a listing cut short", listing(ours).slice(0, -20)],
			["no listing", "hdiutil: info failed - Resource busy"],
		] as const) {
			assert.equal(attachedDiskImages(plist), undefined, what);
		}
	});

	test("a folder tree is removed only when its folder is ordinary, with nothing mounted at it", async () => {
		const root = makeTempDir("atomic-unmounted-folder-");
		mkdirSync(join(root, "plain"));
		await assertUnmountedFolder(join(root, "plain"));
		await assertUnmountedFolder(join(root, "missing"));
		if (process.platform !== "win32") {
			symlinkSync(join(root, "plain"), join(root, "link"));
			await assert.rejects(assertUnmountedFolder(join(root, "link")), /isn't a plain folder/u);
		}
		// A folder that can't be looked at is never taken for a missing one.
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			mkdirSync(join(root, "closed/inner"), { recursive: true });
			chmodSync(join(root, "closed"), 0o000);
			try {
				await assert.rejects(assertUnmountedFolder(join(root, "closed/inner")), (error: NodeJS.ErrnoException) => {
					return error.code === "EACCES";
				});
			} finally {
				chmodSync(join(root, "closed"), 0o755);
			}
		}
	});

	test.skipIf(process.platform === "win32")(
		"a copy hdiutil lists as attached writable, without saying, or in a listing Atomic can't read in whole, is left attached and only to be looked at",
		async () => {
			const root = makeTempDir("atomic-macos-writable-");
			const folder = join(root, "copy", "files");
			mkdirSync(folder, { recursive: true });
			const image = join(root, "copy", "generation.sparseimage");
			writeFileSync(image, "");
			const listed = join(realpathSync(join(root, "copy")), "generation.sparseimage");
			const bin = join(root, "bin");
			mkdirSync(bin);
			const log = join(root, "hdiutil.log");
			const listing = join(root, "info.plist");
			writeFileSync(log, "");
			// A stand-in hdiutil: `info` prints the listing a case sets, and every call is logged.
			writeFileSync(
				join(bin, "hdiutil"),
				`#!/bin/sh\necho "$@" >> ${quoteShellWord(log)}\nif [ "$1" = info ]; then cat ${quoteShellWord(listing)}; fi\nexit 0\n`,
			);
			chmodSync(join(bin, "hdiutil"), 0o755);
			const ours = (writeable: string) =>
				`<dict><key>image-path</key><string>${listed}</string><key>system-entities</key><array><dict><key>dev-entry</key><string>/dev/disk9</string></dict></array>${writeable}</dict>`;
			const listingOf = (...entries: string[]) =>
				`<?xml version="1.0"?><plist version="1.0"><dict><key>images</key><array>${entries.join("")}</array></dict></plist>`;
			const readOnly = "<key>writeable</key><false/>";
			const previousPath = process.env.PATH;
			process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
			try {
				for (const [entries, refusal] of [
					[[ours("<key>writeable</key><true/>")], /is attached writable, not as a read-only copy/u],
					[[ours("")], /can't be checked/u],
					// What a later entry that doesn't name its file says is not this copy's.
					[[ours(""), `<dict>${readOnly}</dict>`], /can't be checked/u],
					[[ours(readOnly), ours(readOnly)], /can't be checked/u],
					[[ours(readOnly), "<dict><key>image-path</key><integer>7</integer></dict>"], /can't be checked/u],
				] as const) {
					writeFileSync(listing, listingOf(...entries));
					await assert.rejects(
						detachLeftoverReadOnlyCopy(folder, image, "apfs-sparseimage"),
						(error: unknown) =>
							error instanceof LeftoverCopyRefusal && !error.detachable && refusal.test(error.message),
					);
				}
				assert.doesNotMatch(readFileSync(log, "utf8"), /detach/u, "nothing was detached");
				writeFileSync(listing, listingOf(ours(readOnly)));
				assert.equal(await detachLeftoverReadOnlyCopy(folder, image, "apfs-sparseimage"), true);
				assert.match(readFileSync(log, "utf8"), /^detach \/dev\/disk9$/mu);
			} finally {
				process.env.PATH = previousPath;
			}
		},
	);

	test.skipIf(process.platform !== "darwin")(
		"on macOS the named copy is detached, and a folder holding another image is left as it is",
		async () => {
			const root = makeTempDir("atomic-macos-leftover-");
			const controller = createDefaultMountController("darwin");
			const ours = join(root, "copy", "generation.sparseimage");
			const other = join(root, "other.sparseimage");
			mkdirSync(join(root, "copy", "files"), { recursive: true });
			await controller.createImage!({ imagePath: ours, sizeBytes: 64 * 1024 * 1024, format: "apfs-sparseimage" });
			await controller.createImage!({ imagePath: other, sizeBytes: 64 * 1024 * 1024, format: "apfs-sparseimage" });
			const folder = join(root, "copy", "files");

			// As a killed restore leaves it: the copy attached read-only, nobody left to detach it.
			const detachOurs = (await attachImageReadOnly(ours, "apfs-sparseimage", folder)).detach;
			cleanups.push(() => detachOurs().catch(() => {}));
			assert.equal(await detachLeftoverReadOnlyCopy(folder, ours, "apfs-sparseimage"), true);
			assert.equal(
				attachedDiskImages(spawnSync("hdiutil", ["info", "-plist"], { encoding: "utf8" }).stdout)?.some(
					(image) => image.imagePath === realpathSync.native(ours),
				),
				false,
			);
			assert.equal(await detachLeftoverReadOnlyCopy(folder, ours, "apfs-sparseimage"), false, "nothing left");

			const detachOther = (await attachImageReadOnly(other, "apfs-sparseimage", folder)).detach;
			cleanups.push(() => detachOther().catch(() => {}));
			await assert.rejects(detachLeftoverReadOnlyCopy(folder, ours, "apfs-sparseimage"), /leaves it attached/u);
			await assert.rejects(assertUnmountedFolder(folder), /has something mounted at it/u);
		},
		120_000,
	);

	test.skipIf(!isElevatedWindows())(
		"on Windows the named copy is detached, and nothing else is",
		{ timeout: 180_000 },
		async () => {
			const root = makeTempDir("atomic-windows-leftover-");
			const controller = createDefaultMountController("win32");
			const ours = join(root, "copy", "generation.vhdx");
			mkdirSync(join(root, "copy", "files"), { recursive: true });
			await controller.createImage!({ imagePath: ours, sizeBytes: 1024 ** 3, format: "vhdx-ntfs" });
			const folder = join(root, "copy", "files");
			const attached = () =>
				spawnSync(
					"powershell.exe",
					["-NoProfile", "-Command", "[string](Get-DiskImage -ImagePath $env:ATOMIC_TEST_IMAGE).Attached"],
					{ encoding: "utf8", env: windowsPowerShellEnvironment({ ...process.env, ATOMIC_TEST_IMAGE: ours }) },
				).stdout.trim();

			const detachOurs = (await attachImageReadOnly(ours, "vhdx-ntfs", folder)).detach;
			cleanups.push(() => detachOurs().catch(() => {}));
			assert.equal(attached(), "True");
			assert.equal(await detachLeftoverReadOnlyCopy(folder, ours, "vhdx-ntfs"), true);
			assert.equal(attached(), "False");
			assert.equal(await detachLeftoverReadOnlyCopy(folder, ours, "vhdx-ntfs"), false, "nothing left");

			// Attached writable, the image isn't a copy a restore attached: it is left attached.
			const powershell = (command: string) =>
				spawnSync("powershell.exe", ["-NoProfile", "-Command", command], {
					encoding: "utf8",
					env: windowsPowerShellEnvironment({ ...process.env, ATOMIC_TEST_IMAGE: ours }),
				});
			const mounted = powershell("Mount-DiskImage -ImagePath $env:ATOMIC_TEST_IMAGE -NoDriveLetter | Out-Null");
			assert.equal(mounted.status, 0, mounted.stderr);
			cleanups.push(async () => {
				powershell("Dismount-DiskImage -ImagePath $env:ATOMIC_TEST_IMAGE | Out-Null");
			});
			await assert.rejects(detachLeftoverReadOnlyCopy(folder, ours, "vhdx-ntfs"), /attached writable/u);
			assert.equal(attached(), "True");
		},
	);
});

describe("worktree images on macOS", () => {
	test.skipIf(process.platform !== "darwin")(
		"a base from a repository with README.md and readme.md keeps both files, saves and restores",
		async () => {
			const root = makeTempDir("atomic-macos-base-");

			const restored = await baseSaveRestoreRoundTrip(root, ["README.md", "readme.md", "package.json"]);

			const names = readdirSync(restored).filter((name) => !name.startsWith("."));
			assert.deepEqual(names.sort(), ["README.md", "package.json", "readme.md"]);
		},
		REAL_IMAGE_TEST_TIMEOUT_MS,
	);

	test.skipIf(process.platform === "win32")(
		"a mount that macOS refuses with Permission denied says to keep the folders on the startup disk",
		async () => {
			const root = makeTempDir("atomic-macos-refused-");
			const bin = join(root, "bin");
			mkdirSync(bin);
			writeFileSync(
				join(bin, "hdiutil"),
				'#!/bin/sh\nif [ "$1" = attach ]; then echo "hdiutil: attach failed - Permission denied" >&2; exit 1; fi\nexit 0\n',
			);
			chmodSync(join(bin, "hdiutil"), 0o755);
			const mountPoint = join(root, "worktree");
			const previousPath = process.env.PATH;
			process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
			try {
				await assert.rejects(
					createDefaultMountController("darwin").mount({
						imagePath: join(root, "worktree.sparseimage"),
						mountPoint,
						format: "apfs-sparseimage",
					}),
					(error: unknown) => {
						assert.ok(error instanceof SnapshotError);
						assert.ok(error.message.includes(`"${mountPoint}"`), error.message);
						assert.match(error.message, /startup disk/u);
						assert.match(error.message, /snapshots\.baseCacheDir/u);
						return true;
					},
				);
			} finally {
				process.env.PATH = previousPath;
			}
		},
	);
});

/** Puts executable shell scripts first on PATH for `run`, then restores PATH and the current folder. */
async function withFakeTools(
	root: string,
	tools: Readonly<Record<string, string>>,
	run: () => Promise<void>,
): Promise<void> {
	const bin = join(root, "bin");
	mkdirSync(bin, { recursive: true });
	for (const [name, body] of Object.entries(tools)) {
		writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
		chmodSync(join(bin, name), 0o755);
	}
	const previousPath = process.env.PATH;
	const previousCwd = process.cwd();
	process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
	try {
		await run();
	} finally {
		process.env.PATH = previousPath;
		process.chdir(previousCwd);
	}
}

/** Writes `f-000001`, `f-000002`, … into a folder, each synced to disk before the next, and the count after each. */
const SYNCED_FILE_WRITER = `
const fs = require("node:fs");
const [dir, progress] = process.argv.slice(1);
fs.mkdirSync(dir, { recursive: true });
for (let i = 1; ; i += 1) {
	const name = "f-" + String(i).padStart(6, "0");
	const fd = fs.openSync(dir + "/" + name, "w");
	fs.writeSync(fd, name.repeat(512));
	fs.fsyncSync(fd);
	fs.closeSync(fd);
	fs.writeFileSync(progress + ".tmp", String(i));
	fs.renameSync(progress + ".tmp", progress);
}
`;

function writtenCount(progress: string): number {
	return existsSync(progress) ? Number(readFileSync(progress, "utf8")) : 0;
}

describe("turn-end saves on macOS", () => {
	test.skipIf(process.platform !== "darwin")(
		"a turn-end save copies the mounted worktree while a program writes to it, and the copy restores",
		async () => {
			const root = makeTempDir("atomic-macos-turn-end-");
			const repo = makeRepo(root, ["package.json"]);
			const snapshots = snapshotSettings(root);
			const agentDir = join(root, "agent");
			mkdirSync(agentDir, { recursive: true });
			const prepared = await prepareSnapshotBase({ repoUrl: repo.url, snapshots, agentDir, env: repo.env });
			const worktree = join(root, "worktree");
			const init = await initSnapshotWorktree({
				cwd: worktree,
				baseId: prepared.base.baseId,
				snapshots,
				agentDir,
				env: repo.env,
			});
			unmountLater(init.imagePath, worktree);
			const imageFolder = dirname(init.imagePath);
			const killedSavesClone = join(
				imageFolder,
				`.atomic-checkpoint-${2 ** 22 + 99}-${await tempOwnerTag()}-killed.sparseimage`,
			);
			writeFileSync(killedSavesClone, "x");
			writeFileSync(join(worktree, "before.txt"), "written just before the save\n");
			const turnEnd = () =>
				saveSnapshot({ cwd: worktree, chain: init.chain, reason: "turn-end", snapshots, agentDir, env: {} });
			const head = () => snapshotHead({ cwd: worktree, chain: init.chain, snapshots, agentDir, env: {} });

			// A save from a clone records what it saved, so a write after it shows as unsaved.
			const first = await turnEnd();
			assert.equal(first.saved, true, first.saved ? "" : first.error.message);
			assert.deepEqual(
				readdirSync(imageFolder).filter((name) => name.startsWith(".atomic-checkpoint-")),
				[],
			);
			const clean = await head();
			assert.equal(clean.saved, true, JSON.stringify(clean));
			writeFileSync(join(worktree, "edited-after-the-save.txt"), "not saved yet\n");
			const dirty = await head();
			assert.equal(dirty.saved, false, JSON.stringify(dirty));

			const progress = join(root, "progress.txt");
			const writer = spawn(process.execPath, ["-e", SYNCED_FILE_WRITER, join(worktree, "w"), progress], {
				stdio: "ignore",
			});
			let writtenBeforeSave = 0;
			try {
				for (let waited = 0; writtenCount(progress) < 20 && waited < 30_000; waited += 50) {
					await new Promise((settle) => setTimeout(settle, 50));
				}
				writtenBeforeSave = writtenCount(progress);
				assert.ok(writtenBeforeSave >= 20, `the writer wrote only ${writtenBeforeSave} files`);
				const saved = await turnEnd();
				assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
				if (saved.saved) {
					assert.equal(saved.engine, "metadata-only");
					// The save keeps its clone of the image, bound to the head it published, for the next save to diff against.
					const { stateDir } = await resolveWorktreeStateDir(snapshots.imageDir, worktree);
					const binding = JSON.parse(readFileSync(join(stateDir, CHECKPOINT_BINDING_FILENAME), "utf8")) as {
						readonly snapshotId: string;
						readonly parent: string;
					};
					assert.equal(binding.snapshotId, saved.snapshotId);
					assert.ok(existsSync(join(stateDir, binding.parent)), binding.parent);
				}
			} finally {
				writer.kill();
				await new Promise((settle) => writer.once("exit", settle));
			}
			assert.deepEqual(
				readdirSync(imageFolder).filter((name) => name.startsWith(".atomic-checkpoint-")),
				[],
			);
			assert.equal(existsSync(killedSavesClone), false);
			writeFileSync(join(worktree, "after.txt"), "the worktree stayed mounted\n");
			assert.equal(readFileSync(join(worktree, "after.txt"), "utf8"), "the worktree stayed mounted\n");

			const restoredDir = join(root, "restored");
			const restored = await restoreSnapshot({ cwd: restoredDir, chain: init.chain, snapshots, agentDir, env: {} });
			assert.equal(restored.status, "restored", JSON.stringify(restored));
			if (restored.status === "restored") unmountLater(restored.imagePath, restoredDir);
			assert.equal(readFileSync(join(restoredDir, "before.txt"), "utf8"), "written just before the save\n");
			assert.equal(readFileSync(join(restoredDir, "edited-after-the-save.txt"), "utf8"), "not saved yet\n");
			assert.equal(existsSync(join(restoredDir, "after.txt")), false);
			const names = readdirSync(join(restoredDir, "w")).sort();
			assert.ok(names.length >= writtenBeforeSave, `${names.length} files restored, ${writtenBeforeSave} written`);
			names.forEach((name, index) => {
				const expected = `f-${String(index + 1).padStart(6, "0")}`;
				assert.equal(name, expected);
				// The last file may have been cut off mid-write when the clone was taken, as a power cut would leave it.
				if (index < names.length - 1) {
					assert.equal(readFileSync(join(restoredDir, "w", name), "utf8"), expected.repeat(512));
				}
			});
		},
		REAL_IMAGE_TEST_TIMEOUT_MS,
	);

	test.skipIf(process.platform !== "darwin")(
		"a checkpoint clones only the image its folder shows, and releasing it deletes the clone",
		async () => {
			const root = makeTempDir("atomic-macos-checkpoint-");
			const controller = createDefaultMountController("darwin");
			const format = "apfs-sparseimage" as const;
			const shown = join(root, "images", "shown.sparseimage");
			const other = join(root, "images", "other.sparseimage");
			const mountPoint = join(root, "worktree");
			for (const imagePath of [shown, other]) {
				await controller.createImage!({ imagePath, sizeBytes: 64 * 1024 * 1024, format });
			}
			await controller.mount({ imagePath: shown, mountPoint, format });
			unmountLater(shown, mountPoint);
			const context = { mountPoint, format, chain: "c", generation: 1, baseId: "b" } as const;
			const shownFile = statSync(shown, { bigint: true });
			// What a save passes: the image file the worktree's record names.
			const recorded = (imagePath: string): BuiltInCheckpointContext => ({
				...context,
				imagePath,
				imageIdentity: { dev: shownFile.dev, ino: shownFile.ino },
			});

			await assert.rejects(
				controller.checkpoint!({ ...context, imagePath: other }),
				(error: unknown) => error instanceof SnapshotError && error.code === "not-mounted",
			);
			const clones = () =>
				readdirSync(join(root, "images")).filter((name) => name.startsWith(".atomic-checkpoint-"));
			assert.deepEqual(clones(), []);

			// A link to the shown image is not the image: it is refused, not followed.
			const link = join(root, "images", "link.sparseimage");
			symlinkSync(shown, link);
			await assert.rejects(
				controller.checkpoint!(recorded(link)),
				(error: unknown) =>
					error instanceof SnapshotError &&
					error.code === "not-mounted" &&
					/not the image file this worktree was set up with/u.test(error.message),
			);
			assert.deepEqual(clones(), []);

			// Without a record of the image file, nothing ties the path to the mounted image: no copy is made, and the
			// refusal says how to record it.
			await assert.rejects(
				controller.checkpoint!({ ...context, imagePath: shown }),
				(error: unknown) =>
					error instanceof SnapshotError &&
					error.code === "no-quick-copy" &&
					error.message.includes("`atomic snapshots save --worktree "),
			);
			assert.deepEqual(clones(), []);
			// A save that may not detach the worktree (a turn-end save) fails on it too, and leaves the worktree mounted.
			await assert.rejects(
				withQuiescedImage(
					controller,
					{ ...context, imagePath: shown },
					{ releaseMount: false, keepMountedAfterSave: true },
					async () => "never",
				),
				(error: unknown) => error instanceof SnapshotError && error.code === "no-quick-copy",
			);
			assert.equal(await controller.mountedImagePath!(mountPoint), realpathSync(shown));
			assert.deepEqual(clones(), []);

			// A clone that names another file than the one the caller checked is refused and removed.
			const otherFile = statSync(other, { bigint: true });
			await assert.rejects(
				cloneImageReflinkOrCopy(shown, join(root, "images", "copy.sparseimage"), {
					requireReflink: true,
					expectSource: { dev: otherFile.dev, ino: otherFile.ino },
				}),
				(error: unknown) => error instanceof SnapshotError && error.code === "not-mounted",
			);
			assert.deepEqual(
				readdirSync(join(root, "images")).filter(
					(name) => name.startsWith(".atomic-clone-") || name === "copy.sparseimage",
				),
				[],
			);

			// Another file put at the image's path after it was mounted is not the image: it is refused, not cloned.
			renameSync(shown, `${shown}.moved`);
			copyFileSync(other, shown);
			await assert.rejects(
				controller.checkpoint!(recorded(shown)),
				(error: unknown) => error instanceof SnapshotError && error.code === "not-mounted",
			);
			assert.deepEqual(clones(), []);
			rmSync(shown);

			// A pipe at the image's path is refused at once: nothing waits for a program to open its other end.
			assert.equal(spawnSync("mkfifo", [shown]).status, 0);
			await assert.rejects(
				controller.checkpoint!(recorded(shown)),
				(error: unknown) => error instanceof SnapshotError && error.code === "not-mounted",
			);
			assert.deepEqual(clones(), []);
			rmSync(shown);
			renameSync(`${shown}.moved`, shown);

			writeFileSync(join(mountPoint, "note.txt"), "flushed before the clone\n");
			const checkpoint = await controller.checkpoint!(recorded(shown));
			assert.ok(checkpoint.clonePath?.endsWith(".sparseimage"), JSON.stringify(checkpoint));
			assert.equal(dirname(checkpoint.clonePath!), join(root, "images"));
			assert.equal(statSync(checkpoint.clonePath!).mode & 0o777, 0o400);
			assert.equal(statSync(checkpoint.clonePath!).size, statSync(shown).size);
			await controller.release!({ handle: checkpoint.handle });
			assert.deepEqual(clones(), []);
		},
		120_000,
	);
});

describe("waking a macOS worktree back in place", () => {
	test.skipIf(process.platform !== "darwin")(
		"a worktree with no edits since its save restores in place after another worktree saved a newer generation",
		async () => {
			const root = makeTempDir("atomic-macos-wake-back-");
			const repo = makeRepo(root, ["package.json"]);
			const snapshots = snapshotSettings(root);
			const agentDir = join(root, "agent");
			mkdirSync(agentDir, { recursive: true });
			const prepared = await prepareSnapshotBase({ repoUrl: repo.url, snapshots, agentDir, env: repo.env });
			const worktreeA = join(root, "a");
			const init = await initSnapshotWorktree({
				cwd: worktreeA,
				baseId: prepared.base.baseId,
				snapshots,
				agentDir,
				env: repo.env,
			});
			unmountLater(init.imagePath, worktreeA);
			const save = (cwd: string) =>
				saveSnapshot({ cwd, chain: init.chain, reason: "manual", snapshots, agentDir, env: {} });
			writeFileSync(join(worktreeA, "package.json"), '{ "from": "a" }\n');
			const first = await save(worktreeA);
			assert.equal(first.saved, true, first.saved ? "" : first.error.message);

			const worktreeB = join(root, "b");
			const woke = await restoreSnapshot({ cwd: worktreeB, chain: init.chain, snapshots, agentDir, env: {} });
			assert.equal(woke.status, "restored");
			if (woke.status === "restored") unmountLater(woke.imagePath, worktreeB);
			writeFileSync(join(worktreeB, "package.json"), '{ "from": "b" }\n');
			const second = await save(worktreeB);
			assert.equal(second.saved, true, second.saved ? "" : second.error.message);

			const back = await restoreSnapshot({ cwd: worktreeA, chain: init.chain, snapshots, agentDir, env: {} });
			assert.equal(back.status, "restored", JSON.stringify(back));
			assert.equal(readFileSync(join(worktreeA, "package.json"), "utf8"), '{ "from": "b" }\n');

			writeFileSync(join(worktreeA, "package.json"), '{ "unsaved": "a" }\n');
			writeFileSync(join(worktreeB, "package.json"), '{ "from": "b", "again": true }\n');
			const third = await save(worktreeB);
			assert.equal(third.saved, true, third.saved ? "" : third.error.message);
			await assert.rejects(
				restoreSnapshot({ cwd: worktreeA, chain: init.chain, snapshots, agentDir, env: {} }),
				(error: unknown) => error instanceof SnapshotError && error.code === "chain-conflict",
			);
			assert.equal(readFileSync(join(worktreeA, "package.json"), "utf8"), '{ "unsaved": "a" }\n');
		},
		REAL_IMAGE_TEST_TIMEOUT_MS,
	);
});

describe("restoring over a worktree whose image is detached", () => {
	test.skipIf(process.platform !== "darwin" && !isElevatedWindows())(
		"restores in place where the detached image is untouched since its save, and refuses where its files changed since",
		async () => {
			const root = makeTempDir("atomic-detached-guard-");
			const repo = makeRepo(root, ["package.json"]);
			const snapshots = snapshotSettings(root);
			const agentDir = join(root, "agent");
			mkdirSync(agentDir, { recursive: true });
			const prepared = await prepareSnapshotBase({ repoUrl: repo.url, snapshots, agentDir, env: repo.env });
			const worktreeA = join(root, "a");
			const init = await initSnapshotWorktree({
				cwd: worktreeA,
				baseId: prepared.base.baseId,
				snapshots,
				agentDir,
				env: repo.env,
			});
			unmountLater(init.imagePath, worktreeA);
			// Saved as a session that ends saves it, which detaches its image.
			const release = (cwd: string) =>
				saveSnapshot({ cwd, chain: init.chain, reason: "release", snapshots, agentDir, env: {} });
			/** Another worktree, restored fresh from the head, writes `contents` and saves a newer generation. */
			const newerFrom = async (name: string, contents: string) => {
				const worktree = join(root, name);
				const woke = await restoreSnapshot({ cwd: worktree, chain: init.chain, snapshots, agentDir, env: {} });
				assert.equal(woke.status, "restored", JSON.stringify(woke));
				if (woke.status === "restored") unmountLater(woke.imagePath, worktree);
				writeFileSync(join(worktree, "package.json"), contents);
				const saved = await release(worktree);
				assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
			};
			writeFileSync(join(worktreeA, "package.json"), '{ "from": "a" }\n');
			const first = await release(worktreeA);
			assert.equal(first.saved, true, first.saved ? "" : first.error.message);
			// The save recorded the image's stamp after detaching it. Its time moved since, as attaching and detaching it
			// again would move it, so only the detached image's files can show it is untouched.
			const detached = statSync(init.imagePath);
			const earlier = new Date(detached.mtimeMs - 3_600_000);
			utimesSync(init.imagePath, earlier, earlier);
			assert.notEqual(statSync(init.imagePath).mtimeMs, detached.mtimeMs);
			await newerFrom("b", '{ "from": "b" }\n');

			// A's image is detached and untouched since its save: its files, read from a read-only attach, show the
			// listing it recorded, so the restore takes it as having no unsaved changes and restores in place.
			const back = await restoreSnapshot({ cwd: worktreeA, chain: init.chain, snapshots, agentDir, env: {} });
			assert.equal(back.status, "restored", JSON.stringify(back));
			assert.equal(readFileSync(join(worktreeA, "package.json"), "utf8"), '{ "from": "b" }\n');

			// An edit nothing saved, then A's image detached: its files no longer show the listing it recorded.
			writeFileSync(join(worktreeA, "package.json"), '{ "unsaved": "a" }\n');
			await createDefaultMountController().unmount({
				imagePath: back.status === "restored" ? back.imagePath : init.imagePath,
				mountPoint: worktreeA,
				format: platformImageFormat(),
			});
			await newerFrom("c", '{ "from": "c" }\n');
			await assert.rejects(
				restoreSnapshot({ cwd: worktreeA, chain: init.chain, snapshots, agentDir, env: {} }),
				(error: unknown) =>
					error instanceof SnapshotError &&
					error.code === "chain-conflict" &&
					error.message.includes("with its unsaved changes; nothing was restored"),
			);
			// It is the worktree again, with the edit, so a fork onto a new chain can save it.
			assert.equal(readFileSync(join(worktreeA, "package.json"), "utf8"), '{ "unsaved": "a" }\n');
		},
		REAL_IMAGE_TEST_TIMEOUT_MS,
	);
});

describe("a macOS restore that fails after mounting", () => {
	test.skipIf(process.platform !== "darwin")(
		"puts the previous image back, mounts it again and counts it clean, when the restored image is untouched",
		async () => {
			const root = makeTempDir("atomic-macos-rollback-");
			const repo = makeRepo(root, ["package.json"]);
			const snapshots = snapshotSettings(root);
			const agentDir = join(root, "agent");
			mkdirSync(agentDir, { recursive: true });
			const prepared = await prepareSnapshotBase({ repoUrl: repo.url, snapshots, agentDir, env: repo.env });
			const worktree = join(root, "a");
			const init = await initSnapshotWorktree({
				cwd: worktree,
				baseId: prepared.base.baseId,
				snapshots,
				agentDir,
				env: repo.env,
			});
			unmountLater(init.imagePath, worktree);
			const save = () =>
				saveSnapshot({ cwd: worktree, chain: init.chain, reason: "manual", snapshots, agentDir, env: {} });
			writeFileSync(join(worktree, "package.json"), '{ "generation": 1 }\n');
			assert.equal((await save()).saved, true);
			writeFileSync(join(worktree, "package.json"), '{ "generation": 2 }\n');
			assert.equal((await save()).saved, true);
			const { stateDir } = await resolveWorktreeStateDir(snapshots.imageDir, worktree);
			const markerBefore = await readChainMarker(stateDir);

			// Rolling back to generation 1 publishes it as generation 3 after mounting it; a head folder nothing can
			// write makes that publish fail after the mount succeeded.
			const heads = join(root, "store", "heads");
			let lockedHeads = false;
			try {
				const outcome = await restoreSnapshot({
					cwd: worktree,
					chain: init.chain,
					generation: 1,
					snapshots,
					agentDir,
					env: {},
					onProgress: (progress) => {
						if (progress.phase === "mount" && !lockedHeads) {
							chmodSync(heads, 0o555);
							lockedHeads = true;
						}
					},
				}).catch((error: unknown) => ({ status: "threw" as const, error }));
				assert.notEqual(outcome.status, "restored");
			} finally {
				chmodSync(heads, 0o755);
			}
			assert.equal(lockedHeads, true);
			assert.equal(readFileSync(join(worktree, "package.json"), "utf8"), '{ "generation": 2 }\n');
			assert.equal(await readRestoreMarker(stateDir), undefined);
			const markerAfter = await readChainMarker(stateDir);
			assert.equal(markerAfter?.generation, 2);
			assert.notDeepEqual(
				markerAfter?.imageStamp,
				markerBefore?.imageStamp,
				"the image put back is marked clean again",
			);
		},
		REAL_IMAGE_TEST_TIMEOUT_MS,
	);
});

describe("restoring a macOS worktree that already holds the head", () => {
	test.skipIf(process.platform !== "darwin")(
		"refuses over unsaved edits, and with force puts the head's files back",
		async () => {
			const root = makeTempDir("atomic-macos-current-");
			const repo = makeRepo(root, ["package.json"]);
			const snapshots = snapshotSettings(root);
			const agentDir = join(root, "agent");
			mkdirSync(agentDir, { recursive: true });
			const prepared = await prepareSnapshotBase({ repoUrl: repo.url, snapshots, agentDir, env: repo.env });
			const worktree = join(root, "a");
			const init = await initSnapshotWorktree({
				cwd: worktree,
				baseId: prepared.base.baseId,
				snapshots,
				agentDir,
				env: repo.env,
			});
			unmountLater(init.imagePath, worktree);
			writeFileSync(join(worktree, "package.json"), '{ "saved": true }\n');
			const saved = await saveSnapshot({
				cwd: worktree,
				chain: init.chain,
				reason: "manual",
				snapshots,
				agentDir,
				env: {},
			});
			assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
			const restore = (force: boolean) =>
				restoreSnapshot({ cwd: worktree, chain: init.chain, force, snapshots, agentDir, env: {} });
			assert.equal((await restore(false)).status, "current");

			writeFileSync(join(worktree, "package.json"), '{ "unsaved": true }\n');
			await assert.rejects(
				restore(false),
				(error: unknown) =>
					error instanceof SnapshotError &&
					error.code === "chain-conflict" &&
					error.message.includes("has unsaved changes; nothing was restored"),
			);
			assert.equal(readFileSync(join(worktree, "package.json"), "utf8"), '{ "unsaved": true }\n');

			const forced = await restore(true);
			assert.equal(forced.status, "restored", JSON.stringify(forced));
			assert.equal(readFileSync(join(worktree, "package.json"), "utf8"), '{ "saved": true }\n');
		},
		REAL_IMAGE_TEST_TIMEOUT_MS,
	);
});

describe("detaching a macOS worktree image", () => {
	const format = "apfs-sparseimage" as const;

	test.skipIf(process.platform === "win32")(
		"a save run from inside the worktree leaves the folder to detach and comes back once the image is attached again",
		async () => {
			const root = makeTempDir("atomic-macos-cwd-");
			const mountPoint = join(root, "worktree");
			mkdirSync(join(mountPoint, "src"), { recursive: true });
			const imagePath = join(root, "worktree.sparseimage");
			await withFakeTools(root, { hdiutil: "exit 0" }, async () => {
				process.chdir(join(mountPoint, "src"));
				const controller = createDefaultMountController("darwin");

				await controller.unmount({ imagePath, mountPoint, format });
				const whileDetached = process.cwd();
				await controller.mount({ imagePath, mountPoint, format });

				assert.equal(whileDetached, root);
				assert.equal(process.cwd(), join(mountPoint, "src"));
			});
		},
	);

	test.skipIf(process.platform === "win32")(
		"a detach that stays busy names the programs and the exact fix, and keeps the current folder",
		{ timeout: 30_000 },
		async () => {
			const root = makeTempDir("atomic-macos-busy-");
			const mountPoint = join(root, "worktree");
			mkdirSync(mountPoint);
			const calls = join(root, "detach-calls");
			await withFakeTools(
				root,
				{
					hdiutil: `[ "$*" = info ] && exit 0; echo "$1" >> "${calls}"; echo 'hdiutil: couldn'"'"'t unmount "disk11" - Resource busy' >&2; exit 16`,
					lsof: 'printf "p4242\\ncnvim\\np4343\\nczsh\\n"',
				},
				async () => {
					process.chdir(mountPoint);

					await assert.rejects(
						createDefaultMountController("darwin").unmount({
							imagePath: join(root, "worktree.sparseimage"),
							mountPoint,
							format,
						}),
						(error: unknown) => {
							assert.ok(error instanceof SnapshotError);
							assert.equal(error.code, "busy");
							assert.equal(error.retryable, true);
							assert.ok(error.message.includes("nvim (pid 4242), zsh (pid 4343)"), error.message);
							assert.ok(error.message.includes("tried 4 times over 7 seconds"), error.message);
							assert.ok(
								error.message.includes(`atomic snapshots save --worktree ${quoteShellWord(mountPoint)}`),
								error.message,
							);
							return true;
						},
					);
					assert.equal(process.cwd(), mountPoint);
					assert.equal(readFileSync(calls, "utf8"), "detach\ndetach\ndetach\ndetach\n");
				},
			);
		},
	);

	test.skipIf(process.platform === "win32")("a detach that is busy for a moment succeeds on a later try", async () => {
		const root = makeTempDir("atomic-macos-busy-once-");
		const mountPoint = join(root, "worktree");
		mkdirSync(mountPoint);
		const calls = join(root, "detach-calls");
		await withFakeTools(
			root,
			{
				hdiutil: `[ "$*" = info ] && exit 0; echo "$1" >> "${calls}"; if [ "$(wc -l < "${calls}")" -lt 2 ]; then echo 'hdiutil: couldn'"'"'t unmount "disk11" - Resource busy' >&2; exit 16; fi; exit 0`,
			},
			async () => {
				await createDefaultMountController("darwin").unmount({
					imagePath: join(root, "worktree.sparseimage"),
					mountPoint,
					format,
				});

				assert.equal(readFileSync(calls, "utf8"), "detach\ndetach\n");
			},
		);
	});

	test.skipIf(process.platform === "win32")(
		"while only git holds the worktree (its maintenance after a commit), the detach keeps waiting for it",
		{ timeout: 30_000 },
		async () => {
			const root = makeTempDir("atomic-macos-git-");
			const mountPoint = join(root, "worktree");
			mkdirSync(mountPoint);
			const calls = join(root, "detach-calls");
			await withFakeTools(
				root,
				{
					hdiutil: `[ "$*" = info ] && exit 0; echo "$1" >> "${calls}"; if [ "$(wc -l < "${calls}")" -lt 5 ]; then echo 'hdiutil: couldn'"'"'t unmount "disk11" - Resource busy' >&2; exit 16; fi; exit 0`,
					lsof: 'printf "p32691\\ncgit\\np32692\\ncgit\\n"',
				},
				async () => {
					await createDefaultMountController("darwin").unmount({
						imagePath: join(root, "worktree.sparseimage"),
						mountPoint,
						format,
					});

					assert.equal(readFileSync(calls, "utf8"), "detach\ndetach\ndetach\ndetach\ndetach\n");
				},
			);
		},
	);

	test.skipIf(process.platform === "win32")(
		"an image is created with room for exactly the configured size",
		async () => {
			const root = makeTempDir("atomic-macos-size-");
			const args = join(root, "create-args");
			await withFakeTools(root, { hdiutil: `echo "$*" > "${args}"` }, async () => {
				await createDefaultMountController("darwin").createImage!({
					imagePath: join(root, "images", "base.sparseimage"),
					sizeBytes: 2 * 1024 * 1024 * 1024,
					format: "apfs-sparseimage",
				});
			});
			assert.match(readFileSync(args, "utf8"), / -sectors 4194304 /u);
		},
	);

	test.skipIf(process.platform !== "darwin")(
		"a mounted worktree volume holds no more than the configured image size",
		async () => {
			const root = makeTempDir("atomic-macos-capacity-");
			const controller = createDefaultMountController("darwin");
			const imagePath = join(root, "images", "worktree.sparseimage");
			const mountPoint = join(root, "worktree");
			const sizeBytes = 256 * 1024 * 1024;
			await controller.createImage!({ imagePath, sizeBytes, format: "apfs-sparseimage" });
			await controller.mount({ imagePath, mountPoint, format: "apfs-sparseimage" });
			try {
				const volume = statfsSync(mountPoint);
				const capacity = volume.blocks * volume.bsize;
				assert.ok(capacity <= sizeBytes, `volume holds ${capacity} bytes, more than ${sizeBytes}`);
				assert.ok(capacity >= sizeBytes / 2, `volume holds only ${capacity} bytes of ${sizeBytes}`);
			} finally {
				await controller.unmount({ imagePath, mountPoint, format: "apfs-sparseimage" });
			}
		},
		120_000,
	);

	test.skipIf(process.platform === "win32")(
		"a detached image is checked through a private read-only attach that counts only once its detach is confirmed",
		async () => {
			const root = makeTempDir("atomic-macos-readonly-");
			const calls = join(root, "calls");
			const imagePath = join(root, "images", "worktree.sparseimage");
			mkdirSync(join(root, "images"));
			writeFileSync(imagePath, "image");
			const imageStamp = await readBackingFileStamp(imagePath);
			const marker = {
				version: 2 as const,
				worktreeId: "wt-000000000000000000000000",
				chain: "chain-1",
				generation: 1,
				snapshotId: "snap-1",
				manifestSha256: "a".repeat(64),
				baseId: `base-${"b".repeat(32)}`,
				baseRawSha256: "c".repeat(64),
				imagePath,
				mountPoint: join(root, "worktree"),
				imageFormat: "apfs-sparseimage" as const,
				imageBytes: 1024,
				imageStamp,
				updatedAt: new Date().toISOString(),
			};
			// The listing recorded for the image; the comparison itself is replaced below.
			const recorded = { digest: "d".repeat(64), fixedAt: { wallMs: Date.now(), monotonicMs: 0, bootId: "test" } };
			const cases = [
				{ name: "attached and detached", attach: "exit 0", detach: "exit 0", calls: ["detach"], untouched: true },
				{
					name: "neither detach confirmed",
					attach: "exit 0",
					detach: "exit 7",
					calls: ["detach", "detach -force"],
					untouched: false,
					leftAttached: true,
				},
				// A refused attach may still have attached: what the folder shows is detached before the refusal stands.
				// ... and `hdiutil info` shows whether another program has it attached.
				{
					name: "attach refused",
					attach: "exit 1",
					detach: "exit 0",
					calls: ["detach", "info -plist"],
					untouched: false,
				},
			];
			// What the volume shows is taken as the recorded listing: only the attach and the detach decide here.
			listingMatches.value = true;
			cleanups.push(async () => {
				listingMatches.value = undefined;
			});
			for (const testCase of cases) {
				writeFileSync(calls, "");
				await withFakeTools(
					root,
					{
						hdiutil: `[ "$*" = info ] && exit 0; echo "$*" >> "${calls}"; if [ "$1" = attach ]; then ${testCase.attach}; fi; if [ "$1" = detach ]; then ${testCase.detach}; fi; if [ "$1" = info ]; then echo '<plist><dict><key>images</key><array/></dict></plist>'; fi; exit 0`,
					},
					async () => {
						const checked = detachedImageShowsListing(
							imagePath,
							"apfs-sparseimage",
							recorded,
							marker.imageStamp,
							undefined,
						);
						if (testCase.leftAttached) {
							// An image the check attached and couldn't detach stops the caller, naming the folder and the fix.
							await assert.rejects(checked, (error: SnapshotError) => {
								assert.equal(error.code, "busy");
								assert.match(error.message, /couldn't detach it again/u);
								assert.match(error.message, /`hdiutil detach -force [^`]*atomic-image-check-[^`]*`/u);
								return true;
							});
							return;
						}
						assert.deepEqual(await checked, testCase.untouched ? imageStamp : undefined, testCase.name);
					},
				);
				const lines = readFileSync(calls, "utf8").trim().split("\n");
				const attached = lines[0]!.split(" ");
				assert.deepEqual(attached.slice(0, 5), ["attach", "-readonly", "-nobrowse", "-noverify", "-mountpoint"]);
				const folder = attached[5]!;
				assert.equal(attached[6], imagePath);
				assert.deepEqual(
					lines.slice(1),
					testCase.calls.map((call) => (call.startsWith("info") ? call : `${call} ${folder}`)),
					testCase.name,
				);
				if (testCase.detach === "exit 0") assert.equal(existsSync(folder), false, testCase.name);
				assert.deepEqual(await readBackingFileStamp(imagePath), imageStamp);
			}

			// Another file at the image's path (one that replaced the image after the detach): never attached, never shown.
			writeFileSync(calls, "");
			await withFakeTools(root, { hdiutil: `echo "$*" >> "${calls}"; exit 0` }, async () => {
				assert.equal(
					await detachedImageShowsListing(
						imagePath,
						"apfs-sparseimage",
						recorded,
						{ ...marker.imageStamp, ino: String(BigInt(marker.imageStamp.ino) + 1n) },
						undefined,
					),
					undefined,
				);
			});
			assert.equal(readFileSync(calls, "utf8"), "");

			writeFileSync(calls, "");
			const stopped = new AbortController();
			stopped.abort(new Error("caller stopped"));
			await withFakeTools(
				root,
				{ hdiutil: `[ "$*" = info ] && exit 0; echo "$*" >> "${calls}"; exit 0` },
				async () => {
					await assert.rejects(
						detachedImageShowsListing(imagePath, "apfs-sparseimage", recorded, marker.imageStamp, stopped.signal),
						/caller stopped/u,
					);
				},
			);
			assert.equal(readFileSync(calls, "utf8"), "");

			// Stopped while the attach runs: whatever it attached at the private folder is detached, then the abort stands.
			writeFileSync(calls, "");
			const midway = new AbortController();
			await withFakeTools(
				root,
				{
					hdiutil: `[ "$*" = info ] && exit 0; echo "$*" >> "${calls}"; if [ "$1" = attach ]; then sleep 5; fi; if [ "$1" = info ]; then echo '<plist><dict><key>images</key><array/></dict></plist>'; fi; exit 0`,
				},
				async () => {
					setTimeout(() => midway.abort(new Error("caller stopped midway")), 300);
					await assert.rejects(
						detachedImageShowsListing(imagePath, "apfs-sparseimage", recorded, marker.imageStamp, midway.signal),
						/caller stopped midway/u,
					);
				},
			);
			const stoppedCalls = readFileSync(calls, "utf8").trim().split("\n");
			const stoppedFolder = stoppedCalls[0]!.split(" ")[5]!;
			assert.deepEqual(stoppedCalls.slice(1), [`detach ${stoppedFolder}`]);
			assert.equal(existsSync(stoppedFolder), false);

			// Only Linux attaches a Linux image (read-only loop mount, tested on real images in the loopback XFS job).
			if (process.platform !== "linux") {
				assert.equal(
					await detachedImageShowsListing(imagePath, "xfs-raw", recorded, marker.imageStamp, undefined),
					undefined,
				);
			}
		},
	);

	test.skipIf(process.platform === "win32")(
		"a wake reads its image's files attached read-only before the mount, and stops when the detach isn't confirmed",
		async () => {
			const root = makeTempDir("atomic-macos-before-mount-");
			const imagePath = join(root, "images", "worktree.sparseimage");
			mkdirSync(join(root, "images"));
			writeFileSync(imagePath, "image");
			const read = (detach: string) =>
				withFakeTools(root, { hdiutil: `if [ "$1" = detach ]; then ${detach}; fi; exit 0` }, async () => {
					await readListingBeforeMount(imagePath, "apfs-sparseimage");
				});
			await read("exit 0");
			assert.deepEqual(readdirSync(join(root, "images")), ["worktree.sparseimage"]);
			await assert.rejects(read("exit 7"), /couldn't detach it again/u);
			assert.equal(
				readdirSync(join(root, "images")).filter((name) => name.startsWith(".atomic-image-check-")).length,
				1,
				"the folder it may still be attached at stays",
			);
		},
	);

	test.skipIf(process.platform === "win32")(
		"creating an image tries again after a moment of Resource busy",
		async () => {
			const root = makeTempDir("atomic-macos-create-");
			const calls = join(root, "create-calls");
			await withFakeTools(
				root,
				{
					hdiutil: `[ "$*" = info ] && exit 0; echo "$1" >> "${calls}"; if [ "$(wc -l < "${calls}")" -lt 2 ]; then echo 'hdiutil: create failed - Resource busy' >&2; exit 1; fi; exit 0`,
				},
				async () => {
					await createDefaultMountController("darwin").createImage!({
						imagePath: join(root, "images", "base.sparseimage"),
						sizeBytes: 64 * 1024 * 1024,
						format: "apfs-sparseimage",
					});

					assert.equal(readFileSync(calls, "utf8"), "create\ncreate\n");
				},
			);
		},
	);

	test.skipIf(process.platform === "win32")(
		"a forced detach of a busy worktree notes the programs using it, then detaches without waiting",
		async () => {
			const root = makeTempDir("atomic-macos-force-");
			const mountPoint = join(root, "worktree");
			mkdirSync(mountPoint);
			const calls = join(root, "detach-calls");
			await withFakeTools(
				root,
				{
					hdiutil: `[ "$*" = info ] && exit 0; echo "$*" >> "${calls}"; if [ "$2" = "-force" ]; then exit 0; fi; echo 'hdiutil: couldn'"'"'t unmount "disk11" - Resource busy' >&2; exit 16`,
					lsof: 'printf "p4242\\ncvim\\n"',
				},
				async () => {
					const outcome = await createDefaultMountController("darwin").unmount({
						imagePath: join(root, "worktree.sparseimage"),
						mountPoint,
						format,
						force: true,
					});

					assert.equal(readFileSync(calls, "utf8"), `detach ${mountPoint}\ndetach -force ${mountPoint}\n`);
					assert.deepEqual(outcome, { forcedWhileInUse: ["vim (pid 4242)"] });
				},
			);
		},
	);
});

describe("worktree images on Windows", () => {
	const powershell = findPowerShell();

	const parseErrors = (script: string): string => {
		const res = spawnSync(
			powershell!,
			[
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				"$errors = $null; $null = [System.Management.Automation.Language.Parser]::ParseInput($env:ATOMIC_TEST_SCRIPT, [ref]$null, [ref]$errors); $errors | ForEach-Object { $_.Message }",
			],
			{ encoding: "utf8", env: { ...process.env, ATOMIC_TEST_SCRIPT: script } },
		);
		assert.equal(res.status, 0, res.stderr);
		return res.stdout.trim();
	};

	test("the check session's PowerShell reaches powershell.exe through cmd.exe unchanged", () => {
		// cmd.exe expands %NAME% even inside quotes, and a double quote ends the quoted script; its line holds 8191
		// characters, the path to powershell.exe and its flags included.
		const script = windowsReadOnlyCheckSessionScript();

		assert.doesNotMatch(script, /["%]/u);
		assert.ok(script.length < 7_500, `the script has ${script.length} characters`);
	});

	test.skipIf(powershell === undefined)("the PowerShell that creates and detaches a worktree image parses", () => {
		const imagePath = "C:\\Users\\O'Brien\\atomic images\\wt-1.vhdx";
		const createScript = windowsCreateImageScript(imagePath, 20 * 1024 ** 3, `${imagePath}.new`);

		assert.equal(parseErrors(createScript), "");
		assert.equal(parseErrors(windowsUnmountImageScript(imagePath, "C:\\Users\\O'Brien\\wt")), "");
		assert.equal(parseErrors(windowsUnmountImageScript(imagePath, "C:\\Users\\O'Brien\\wt", { force: true })), "");
		assert.equal(parseErrors(windowsMountImageScript(imagePath, "C:\\Users\\O'Brien\\wt")), "");
		assert.equal(parseErrors(windowsReadOnlyCheckSessionScript()), "");
		assert.equal(parseErrors(windowsReclaimReadOnlyCheckScript(imagePath, "C:\\Users\\O'Brien\\check")), "");
		assert.equal(parseErrors(windowsAttachmentScript(imagePath, "C:\\Users\\O'Brien\\wt\\")), "");
		assert.match(createScript, /maximum=20480 type=expandable/u);
	});

	test("windowsAttachmentScript strips trailing backslashes in linear time", () => {
		assert.ok(windowsAttachmentScript("C:\\img.vhdx", "C:\\wt\\repo\\\\\\").includes("$target = 'C:\\wt\\repo';"));
		assert.ok(windowsAttachmentScript("C:\\img.vhdx", "C:\\wt\\repo").includes("$target = 'C:\\wt\\repo';"));
		assert.ok(windowsAttachmentScript("C:\\img.vhdx", "\\\\\\").includes("$target = '';"));

		// A linear trim of this path takes milliseconds; the backtracking regular expression it replaced took tens of
		// seconds. The budget leaves a loaded CI runner generous headroom, far below that.
		const budgetMs = 2_000;
		const adversarial = `C:\\${"\\".repeat(320_000)}x`;
		const start = performance.now();
		const script = windowsAttachmentScript("C:\\img.vhdx", adversarial);
		const elapsedMs = performance.now() - start;
		assert.ok(script.includes(`$target = '${adversarial}';`));
		assert.ok(elapsedMs < budgetMs, `Expected linear-time backslash trimming, took ${elapsedMs.toFixed(1)} ms`);
	});

	test.skipIf(powershell === undefined)(
		"the C# the detach check loads compiles, and finds the most recently written files",
		{ timeout: 60_000 },
		() => {
			const root = makeTempDir("atomic-windows-helper-");
			writeFileSync(join(root, "older.txt"), "a");
			mkdirSync(join(root, "node_modules"));
			writeFileSync(join(root, "node_modules", "skipped.js"), "b");
			mkdirSync(join(root, "logs"));
			writeFileSync(join(root, "logs", "newest.log"), "c");
			const script = windowsUnmountImageScript("C:\\images\\wt.vhdx", "C:\\wt");
			const res = spawnSync(
				powershell!,
				[
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					"$ast = [System.Management.Automation.Language.Parser]::ParseInput($env:ATOMIC_TEST_SCRIPT, [ref]$null, [ref]$null); $addType = $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.CommandAst] -and $node.GetCommandName() -eq 'Add-Type' }, $true) | Select-Object -First 1; Add-Type -TypeDefinition $addType.CommandElements[2].Value; [AtomicWorktreeVolume]::RecentFiles($env:ATOMIC_TEST_ROOT, 10) | ForEach-Object { Split-Path -Leaf $_ }",
				],
				{ encoding: "utf8", env: { ...process.env, ATOMIC_TEST_SCRIPT: script, ATOMIC_TEST_ROOT: root } },
			);

			assert.equal(res.status, 0, res.stderr);
			assert.deepEqual(res.stdout.trim().split(/\r?\n/u).sort(), ["newest.log", "older.txt"]);
		},
	);

	test.skipIf(powershell === undefined)(
		"detaching an image that doesn't exist yet succeeds, as a restore on a fresh machine does",
		() => {
			const root = makeTempDir("atomic-windows-fresh-");
			const script = windowsUnmountImageScript(join(root, "never-created.vhdx"), join(root, "wt"));

			const res = spawnSync(powershell!, ["-NoProfile", "-NonInteractive", "-Command", `${script}; exit 0`], {
				encoding: "utf8",
			});

			assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
		},
	);

	test.skipIf(process.platform !== "win32")(
		"the Windows mount controller detaches an image that doesn't exist yet without an error",
		async () => {
			const root = makeTempDir("atomic-windows-fresh-");

			await createDefaultMountController("win32").unmount({
				imagePath: join(root, "never-created.vhdx"),
				mountPoint: join(root, "wt"),
				format: "vhdx-ntfs",
			});
		},
	);

	test.skipIf(!isElevatedWindows())(
		"a read-only check never detaches an image someone else attached, read-write or read-only, even when stopped",
		{ timeout: 180_000 },
		async () => {
			const root = makeTempDir("atomic-windows-ro-refused-");
			const imagePath = join(root, "worktree.vhdx");
			const worktree = join(root, "worktree");
			const controller = createDefaultMountController("win32");
			await controller.createImage!({ imagePath, sizeBytes: 1024 ** 3, format: "vhdx-ntfs" });
			const powershell = (command: string) =>
				spawnSync("powershell.exe", ["-NoProfile", "-Command", command], {
					encoding: "utf8",
					env: windowsPowerShellEnvironment({ ...process.env, ATOMIC_TEST_IMAGE: imagePath }),
				});
			const attached = () =>
				powershell("[string](Get-DiskImage -ImagePath $env:ATOMIC_TEST_IMAGE).Attached").stdout.trim();
			const probe = join(root, "probe");
			mkdirSync(probe);
			const stopped = new AbortController();
			stopped.abort(new Error("caller stopped"));

			// A worktree attached read-write, with a file in it.
			await controller.mount({ imagePath, mountPoint: worktree, format: "vhdx-ntfs" });
			unmountLater(imagePath, worktree);
			writeFileSync(join(worktree, "work.txt"), "unsaved work");
			// Attached by someone else: the check stops its caller (`busy`), and leaves the image as it is.
			await assert.rejects(attachImageReadOnly(imagePath, "vhdx-ntfs", probe), /is attached by another program/u);
			await assert.rejects(attachImageReadOnly(imagePath, "vhdx-ntfs", probe, stopped.signal), /caller stopped/u);
			assert.equal(readFileSync(join(worktree, "work.txt"), "utf8"), "unsaved work");
			assert.equal(attached(), "True");
			await controller.unmount({ imagePath, mountPoint: worktree, format: "vhdx-ntfs" });

			// The same image attached read-only by someone else, with no drive letter and no folder.
			const other = powershell(
				"Mount-DiskImage -ImagePath $env:ATOMIC_TEST_IMAGE -Access ReadOnly -NoDriveLetter | Out-Null",
			);
			assert.equal(other.status, 0, other.stderr);
			cleanups.push(async () => {
				powershell("Dismount-DiskImage -ImagePath $env:ATOMIC_TEST_IMAGE | Out-Null");
			});
			await assert.rejects(attachImageReadOnly(imagePath, "vhdx-ntfs", probe), /is attached by another program/u);
			await assert.rejects(attachImageReadOnly(imagePath, "vhdx-ntfs", probe, stopped.signal), /caller stopped/u);
			assert.equal(attached(), "True");
		},
	);

	test.skipIf(!isElevatedWindows())(
		"a read-only check whose process is killed while the image is attached leaves it detached, and the worktree mounts writable",
		{ timeout: 180_000 },
		async () => {
			const root = makeTempDir("atomic-windows-ro-killed-");
			const imagePath = join(root, "worktree.vhdx");
			await createDefaultMountController("win32").createImage!({
				imagePath,
				sizeBytes: 1024 ** 3,
				format: "vhdx-ntfs",
			});
			// Bounded: a PowerShell call that hangs ends after 60 s instead of holding the test past its own timeout.
			const powershell = (command: string) =>
				spawnSync("powershell.exe", ["-NoProfile", "-Command", command], {
					encoding: "utf8",
					env: windowsPowerShellEnvironment({ ...process.env, ATOMIC_TEST_IMAGE: imagePath }),
					timeout: 60_000,
				});
			const attached = () =>
				powershell("[string](Get-DiskImage -ImagePath $env:ATOMIC_TEST_IMAGE).Attached").stdout.trim();
			cleanups.push(async () => {
				powershell("Dismount-DiskImage -ImagePath $env:ATOMIC_TEST_IMAGE | Out-Null");
			});
			const script = join(root, "start-check.ts");
			const folder = join(root, "check");
			mkdirSync(folder);
			writeFileSync(
				script,
				[
					`import { WindowsReadOnlyCheckSession } from ${JSON.stringify(pathToFileURL(join(process.cwd(), "packages/coding-agent/src/core/snapshots/image-platform.ts")).href)};`,
					`const session = await WindowsReadOnlyCheckSession.start(${JSON.stringify(imagePath)});`,
					`void session.attach(${JSON.stringify(folder)}).then((outcome) => console.log(outcome));`,
					"setInterval(() => {}, 1000);",
					"",
				].join("\n"),
			);

			// Atomic, here a process of its own, is killed while its check has the image attached.
			const checker = spawn(process.execPath, ["--import", "jiti/register", script], {
				stdio: ["ignore", "pipe", "inherit"],
			});
			const exited = new Promise<number | null>((resolve) => checker.once("exit", resolve));
			// Runs before the detach above (cleanups run last first), whatever stopped the test.
			cleanups.push(async () => {
				if (checker.exitCode === null && checker.signalCode === null) checker.kill("SIGKILL");
				await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000))]);
			});
			const said = await Promise.race([
				new Promise<string>((resolve) => checker.stdout.once("data", (chunk) => resolve(String(chunk).trim()))),
				exited.then((code) => `exited with ${code}`),
			]);
			assert.equal(said, "ATOMIC_CHECK_ATTACHED");
			assert.equal(attached(), "True");
			checker.kill("SIGKILL");
			await exited;

			// The check's session outlives it, sees its input end, and detaches the image.
			const deadline = Date.now() + 60_000;
			while (attached() !== "False" && Date.now() < deadline)
				await new Promise((resolve) => setTimeout(resolve, 500));
			assert.equal(attached(), "False");

			// So the worktree mounts again writable, not on the read-only attach a killed check would have left.
			const controller = createDefaultMountController("win32");
			const worktree = join(root, "worktree");
			await controller.mount({ imagePath, mountPoint: worktree, format: "vhdx-ntfs" });
			unmountLater(imagePath, worktree);
			writeFileSync(join(worktree, "after-the-kill.txt"), "written");
			assert.equal(readFileSync(join(worktree, "after-the-kill.txt"), "utf8"), "written");
		},
	);

	test.skipIf(!isElevatedWindows())(
		"a base from a repository checks out into the NTFS volume root, saves and restores",
		async () => {
			const root = makeTempDir("atomic-windows-base-");

			const restored = await baseSaveRestoreRoundTrip(root, ["README.md", "package.json"]);

			const names = readdirSync(restored).filter((name) => !name.startsWith(".") && !name.startsWith("$"));
			assert.deepEqual(names.filter((name) => name !== "System Volume Information").sort(), [
				"README.md",
				"package.json",
			]);
		},
		REAL_IMAGE_TEST_TIMEOUT_MS,
	);

	test.skipIf(!isElevatedWindows())(
		"whether an image is attached anywhere is asked of Windows' own PowerShell, never a powershell.exe on PATH",
		{ timeout: 300_000 },
		async () => {
			const root = makeTempDir("atomic-windows-attached-probe-");
			const snapshots = snapshotSettings(root);
			const agentDir = join(root, "agent");
			mkdirSync(agentDir, { recursive: true });
			const env = {};
			const prepared = await prepareSnapshotBase({
				imageSizeBytes: snapshots.imageSizeBytes,
				envHash: "sha256:attached-probe-windows-test",
				snapshots,
				agentDir,
				env,
			});
			const worktree = join(root, "worktree");
			const init = await initSnapshotWorktree({
				cwd: worktree,
				baseId: prepared.base.baseId,
				chain: "doc",
				snapshots,
				agentDir,
				env,
			});
			unmountLater(init.imagePath, worktree);
			// A powershell.exe first on PATH that isn't PowerShell: it refuses PowerShell's options, so its answer is never
			// that the image is attached or detached.
			const bin = join(root, "bin");
			mkdirSync(bin);
			copyFileSync(
				join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"),
				join(bin, "powershell.exe"),
			);
			const asked = async (): Promise<"detached" | "attached" | "unknown"> => {
				const previousPath = process.env.PATH;
				process.env.PATH = `${bin}${delimiter}${previousPath ?? ""}`;
				try {
					return await checkWindowsImageAttachmentState(init.imagePath);
				} finally {
					process.env.PATH = previousPath;
				}
			};

			assert.equal(await asked(), "attached", "the worktree's image is attached at its folder");
			const released = await saveSnapshot({
				cwd: worktree,
				chain: "doc",
				reason: "release",
				snapshots,
				agentDir,
				env,
			});
			assert.equal(released.saved, true, released.saved ? "" : released.error.message);
			assert.equal(await asked(), "detached", "the release detached it");
		},
	);

	test.skipIf(!isElevatedWindows())(
		"a file deleted at the top of a mounted worktree after a save fixed its content keeps the walked listing out",
		{ timeout: 300_000 },
		async () => {
			const { readClock, readWorktreeListing, recordableListing } = await import(
				"../../packages/coding-agent/src/core/snapshots/worktree-changes.js"
			);
			const root = makeTempDir("atomic-windows-top-delete-");
			const snapshots = snapshotSettings(root);
			const agentDir = join(root, "agent");
			mkdirSync(agentDir, { recursive: true });
			const env = {};
			const prepared = await prepareSnapshotBase({
				imageSizeBytes: snapshots.imageSizeBytes,
				envHash: "sha256:top-delete-windows-test",
				snapshots,
				agentDir,
				env,
			});
			const worktree = join(root, "worktree");
			const init = await initSnapshotWorktree({
				cwd: worktree,
				baseId: prepared.base.baseId,
				chain: "doc",
				snapshots,
				agentDir,
				env,
			});
			unmountLater(init.imagePath, worktree);
			writeFileSync(join(worktree, "top.txt"), "top");
			await new Promise((resolve) => setTimeout(resolve, 500));
			// The moment a save fixes the worktree's content, then a deletion at the volume's top folder, which the worktree
			// folder shows: only that folder's own times can show it.
			const fixedAt = await readClock();
			await new Promise((resolve) => setTimeout(resolve, 500));
			rmSync(join(worktree, "top.txt"));

			const walked = await readWorktreeListing(worktree);

			assert.equal(await recordableListing(walked, fixedAt), undefined);
		},
	);

	test.skipIf(!isElevatedWindows())(
		"a release of a worktree nobody changed since its last save detaches it and makes no new generation",
		{ timeout: REAL_IMAGE_TEST_TIMEOUT_MS },
		async () => {
			const root = makeTempDir("atomic-windows-idle-release-");
			const snapshots = snapshotSettings(root);
			const agentDir = join(root, "agent");
			mkdirSync(agentDir, { recursive: true });
			const env = {};
			const prepared = await prepareSnapshotBase({
				imageSizeBytes: snapshots.imageSizeBytes,
				envHash: "sha256:idle-release-windows-test",
				snapshots,
				agentDir,
				env,
			});
			const worktree = join(root, "worktree");
			const init = await initSnapshotWorktree({
				cwd: worktree,
				baseId: prepared.base.baseId,
				chain: "doc",
				snapshots,
				agentDir,
				env,
			});
			unmountLater(init.imagePath, worktree);
			// The new image's volume holds no file yet, so its top folder has no entry at all, not even `.` or `..`: init still
			// records the listing it read before the mount.
			const initMarker = await readChainMarker(
				(await resolveWorktreeStateDir(snapshots.imageDir, worktree)).stateDir,
			);
			assert.match(String(initMarker?.worktreeListingDigest), /^[0-9a-f]{64}$/u);
			const release = (keepMounted?: true) =>
				saveSnapshot({ cwd: worktree, chain: "doc", reason: "release", keepMounted, snapshots, agentDir, env });
			const attached = () =>
				spawnSync(
					"powershell.exe",
					["-NoProfile", "-Command", "[string](Get-DiskImage -ImagePath $env:ATOMIC_TEST_IMAGE).Attached"],
					{
						encoding: "utf8",
						env: windowsPowerShellEnvironment({ ...process.env, ATOMIC_TEST_IMAGE: init.imagePath }),
						timeout: 60_000,
					},
				).stdout.trim();
			writeFileSync(join(worktree, "a.txt"), "first");
			const first = await release(true);
			assert.equal(first.saved && first.generation, 1, first.saved ? "" : first.error.message);

			// The read-only check of the detached image shows the files the save recorded from the worktree folder.
			const idle = await release();
			assert.equal(idle.saved && idle.unchanged, true, idle.saved ? JSON.stringify(idle) : idle.error.message);
			assert.equal(idle.saved && idle.generation, 1);
			assert.equal(idle.saved && idle.uploadedBytes, 0);
			assert.equal(attached(), "False", "the release leaves the image detached, the check's attach included");

			// A file written after the worktree is mounted again makes a new generation.
			const woke = await restoreSnapshot({ cwd: worktree, chain: "doc", snapshots, agentDir, env });
			assert.equal(woke.status, "current", JSON.stringify(woke));
			writeFileSync(join(worktree, "b.txt"), "changed");
			const changed = await release();
			assert.equal(changed.saved && changed.unchanged, false, changed.saved ? "" : changed.error.message);
			assert.equal(changed.saved && changed.generation, 2);
		},
	);

	test.skipIf(!isElevatedWindows())(
		"a program running from the worktree stops a save that detaches it, which names it; a forced save detaches anyway",
		{ timeout: REAL_IMAGE_TEST_TIMEOUT_MS },
		async () => {
			const root = makeTempDir("atomic-windows-busy-");
			const repo = makeRepo(root, ["README.md"]);
			// Atomic's Windows controller without shadow copies, as where Windows can't make one (not elevated, or the
			// Volume Shadow Copy service disabled): the save detaches the worktree.
			const { checkpoint: _checkpoint, release: _release, ...detaching } = createDefaultMountController("win32");
			const snapshots = snapshotSettings(root, detaching);
			const prepared = await prepareSnapshotBase({ repoUrl: repo.url, snapshots, env: repo.env });
			const worktree = join(root, "worktree");
			const init = await initSnapshotWorktree({
				cwd: worktree,
				baseId: prepared.base.baseId,
				snapshots,
				env: repo.env,
			});
			unmountLater(init.imagePath, worktree);
			const acl = spawnSync(
				"powershell.exe",
				[
					"-NoProfile",
					"-Command",
					"$a = Get-Acl -LiteralPath $env:ATOMIC_TEST_IMAGE; $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User; [string]$a.AreAccessRulesProtected; @($a.Access | Where-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]) -eq $me -and ($_.FileSystemRights -band [System.Security.AccessControl.FileSystemRights]::Modify) -eq [System.Security.AccessControl.FileSystemRights]::Modify }).Count",
				],
				{
					encoding: "utf8",
					env: windowsPowerShellEnvironment({ ...process.env, ATOMIC_TEST_IMAGE: init.imagePath }),
				},
			);
			assert.deepEqual(acl.stdout.trim().split(/\r?\n/u), ["True", "1"], acl.stderr);
			mkdirSync(join(worktree, "bin"));
			copyFileSync(
				join(process.env.SystemRoot ?? "C:\\Windows", "System32", "PING.EXE"),
				join(worktree, "bin", "ping.exe"),
			);
			const holder = spawn(join(worktree, "bin", "ping.exe"), ["-n", "120", "127.0.0.1"], {
				cwd: join(worktree, "bin"),
				stdio: "ignore",
			});
			try {
				await new Promise((resolve) => setTimeout(resolve, 1_000));
				writeFileSync(join(worktree, "README.md"), "edited\n");

				const refused = await saveSnapshot({
					cwd: worktree,
					chain: init.chain,
					reason: "manual",
					snapshots,
					env: {},
				});

				assert.equal(refused.saved, false);
				if (refused.saved) return;
				assert.equal(refused.error.code, "busy");
				assert.ok(refused.error.message.includes(`ping.exe (pid ${holder.pid})`), refused.error.message);
				assert.ok(refused.error.message.includes("--force"), refused.error.message);
				assert.equal(readFileSync(join(worktree, "README.md"), "utf8"), "edited\n");

				const forced = await saveSnapshot({
					cwd: worktree,
					chain: init.chain,
					reason: "manual",
					force: true,
					snapshots,
					env: {},
				});

				assert.equal(forced.saved, true, forced.saved ? "" : forced.error.message);
				if (forced.saved)
					assert.ok(
						forced.forcedWhileInUse?.includes(`ping.exe (pid ${holder.pid})`),
						String(forced.forcedWhileInUse),
					);
			} finally {
				holder.kill();
			}
		},
	);

	test.skipIf(!isElevatedWindows())(
		"a base from a repository with README.md and readme.md is refused, naming both",
		async () => {
			const root = makeTempDir("atomic-windows-case-");
			const repo = makeRepo(root, ["README.md", "readme.md"]);

			await assert.rejects(
				prepareSnapshotBase({ repoUrl: repo.url, snapshots: snapshotSettings(root), env: repo.env }),
				(error: unknown) =>
					error instanceof SnapshotError &&
					error.code === "path-collision" &&
					error.message.includes('"README.md" and "readme.md"'),
			);
		},
		REAL_IMAGE_TEST_TIMEOUT_MS,
	);
});

describe("a Windows worktree folder shows its own chain's volume", () => {
	const powershell = findPowerShell();
	const ps = (script: string): { readonly status: number | null; readonly out: string; readonly err: string } => {
		const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
			encoding: "utf8",
			env: windowsPowerShellEnvironment(),
		});
		return { status: res.status, out: res.stdout.trim(), err: res.stderr.trim() };
	};
	const dataPartition = (image: string): string =>
		`(Get-Partition -DiskNumber (Get-DiskImage -ImagePath '${image}' | Get-Disk).Number | Where-Object Type -eq 'Basic')`;
	const imageShownAt = (folder: string): string =>
		ps(
			`$p = Get-Partition | Where-Object { $_.AccessPaths -icontains '${folder}\\' } | Select-Object -First 1; if ($p) { (Get-Disk -Number $p.DiskNumber).Location }`,
		).out.toLowerCase();
	const attached = (image: string): string => ps(`(Get-DiskImage -ImagePath '${image}').Attached`).out;

	test.skipIf(powershell === undefined)(
		"the PowerShell that prepares, attaches and checks a mount folder parses",
		() => {
			const parseErrors = (script: string): string => {
				const res = spawnSync(
					powershell!,
					[
						"-NoProfile",
						"-NonInteractive",
						"-Command",
						"$errors = $null; $null = [System.Management.Automation.Language.Parser]::ParseInput($env:ATOMIC_TEST_SCRIPT, [ref]$null, [ref]$errors); $errors | ForEach-Object { $_.Message }",
					],
					{ encoding: "utf8", env: { ...process.env, ATOMIC_TEST_SCRIPT: script } },
				);
				assert.equal(res.status, 0, res.stderr);
				return res.stdout.trim();
			};
			const imagePath = "C:\\Users\\O'Brien\\atomic images\\wt-1.vhdx";
			const folder = "C:\\Users\\O'Brien\\wt";
			const identity = chainVhdxIdentity("chain-a");

			assert.equal(parseErrors(windowsPrepareMountPointScript(folder)), "");
			assert.equal(
				parseErrors(
					windowsMountImageScript(imagePath, folder, {
						diskGuid: identity.diskGuid,
						partitionGuids: [identity.partitionGuid(0), identity.partitionGuid(1)],
					}),
				),
				"",
			);
			assert.equal(parseErrors(windowsVerifyMountScript(imagePath, folder)), "");
		},
	);

	test.skipIf(powershell === undefined)("the C# the mount folder checks load compiles", { timeout: 60_000 }, () => {
		const res = spawnSync(
			powershell!,
			[
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				"$ast = [System.Management.Automation.Language.Parser]::ParseInput($env:ATOMIC_TEST_SCRIPT, [ref]$null, [ref]$null); $addType = $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.CommandAst] -and $node.GetCommandName() -eq 'Add-Type' }, $true) | Select-Object -First 1; Add-Type -TypeDefinition $addType.CommandElements[2].Value; [AtomicMountPoint].GetMethods().Name -join ','",
			],
			{
				encoding: "utf8",
				env: { ...process.env, ATOMIC_TEST_SCRIPT: windowsVerifyMountScript("C:\\i.vhdx", "C:\\wt") },
			},
		);

		assert.equal(res.status, 0, res.stderr);
		for (const method of ["VolumeAt", "Remove", "ReparseTarget"]) assert.ok(res.stdout.includes(method), res.stdout);
	});

	test.skipIf(!isElevatedWindows())(
		"copies of one base carry their own chain's identity, never share a folder, a folder left by a crash is reused, and a failed attach leaves nothing attached",
		{ timeout: 600_000 },
		async () => {
			const root = makeTempDir("atomic-windows-identity-");
			const controller = createDefaultMountController("win32");
			const image = (name: string) => join(root, `${name}.vhdx`);
			const folder = (name: string) => join(root, "wt", name);
			await controller.createImage!({ imagePath: image("base"), sizeBytes: 256 * 1024 * 1024, format: "vhdx-ntfs" });
			for (const name of ["a", "a-copy", "b", "c", "d", "e"]) copyFileSync(image("base"), image(name));
			for (const name of ["a", "b", "c", "d", "e"]) {
				await assignWorktreeImageIdentity({ imagePath: image(name), format: "vhdx-ntfs", chain: `chain-${name}` });
			}
			copyFileSync(image("a"), image("a-copy"));
			for (const name of ["a", "a-copy", "b", "c", "d", "e"]) {
				cleanups.push(async () => {
					ps(`Dismount-DiskImage -ImagePath '${image(name)}' -ErrorAction SilentlyContinue | Out-Null`);
				});
			}
			const mount = (name: string, at = name) =>
				controller.mount({ imagePath: image(name), mountPoint: folder(at), format: "vhdx-ntfs" });

			await mount("a");
			await mount("b");
			const a = chainVhdxIdentity("chain-a");
			const dataIndex = (await readVhdxIdentity(image("base"))).partitions.find((p) =>
				p.typeGuid.startsWith("ebd0a0a2"),
			)!.index;
			assert.equal(ps(`${dataPartition(image("a"))}.Guid`).out.toLowerCase(), `{${a.partitionGuid(dataIndex)}}`);
			writeFileSync(join(folder("a"), "only-a.txt"), "a");
			writeFileSync(join(folder("b"), "only-b.txt"), "b");
			assert.deepEqual(
				readdirSync(folder("b")).filter((name) => name.startsWith("only")),
				["only-b.txt"],
			);

			await assert.rejects(mount("a-copy"), (error: unknown) => {
				assert.ok(error instanceof SnapshotError && error.code === "mount-mismatch", String(error));
				assert.match(error.message, /same disk identity/u);
				return true;
			});
			assert.equal(attached(image("a-copy")), "False");

			mkdirSync(folder("shared"), { recursive: true });
			assert.equal(
				ps(`Add-PartitionAccessPath -InputObject ${dataPartition(image("b"))} -AccessPath '${folder("shared")}\\'`)
					.status,
				0,
			);
			await mount("c", "shared");
			assert.equal(imageShownAt(folder("shared")), image("c").toLowerCase());
			assert.equal(imageShownAt(folder("b")), image("b").toLowerCase());

			mkdirSync(folder("taken"), { recursive: true });
			assert.equal(
				ps(
					`Mount-DiskImage -ImagePath '${image("d")}' -NoDriveLetter | Out-Null; Add-PartitionAccessPath -InputObject ${dataPartition(image("d"))} -AccessPath '${folder("taken")}\\'`,
				).status,
				0,
			);
			await assert.rejects(mount("e", "taken"), (error: unknown) => {
				assert.ok(error instanceof SnapshotError && error.code === "mount-mismatch", String(error));
				assert.match(error.message, /another disk's volume/u);
				return true;
			});
			assert.equal(attached(image("e")), "False");
			assert.equal(imageShownAt(folder("taken")), image("d").toLowerCase());

			assert.equal(
				ps(
					`Remove-PartitionAccessPath -InputObject ${dataPartition(image("a"))} -AccessPath '${folder("a")}\\'; Add-PartitionAccessPath -InputObject ${dataPartition(image("b"))} -AccessPath '${folder("a")}\\'`,
				).status,
				0,
			);
			await assert.rejects(
				controller.verifyMountIdentity!({ imagePath: image("a"), mountPoint: folder("a"), format: "vhdx-ntfs" }),
				(error: unknown) => error instanceof SnapshotError && error.code === "mount-mismatch",
			);
			await mount("a");
			assert.equal(imageShownAt(folder("a")), image("a").toLowerCase());
			assert.ok(readdirSync(folder("a")).includes("only-a.txt"));

			assert.equal(ps(`Dismount-DiskImage -ImagePath '${image("c")}' | Out-Null`).status, 0);
			await assert.rejects(mkdir(folder("shared"), { recursive: true }), /ENOENT/u);
			await mount("c", "shared");
			assert.equal(imageShownAt(folder("shared")), image("c").toLowerCase());

			mkdirSync(folder("full"), { recursive: true });
			writeFileSync(join(folder("full"), "kept.txt"), "kept");
			await assert.rejects(mount("e", "full"));
			assert.equal(attached(image("e")), "False");
			assert.deepEqual(readdirSync(folder("full")), ["kept.txt"]);

			await controller.unmount({ imagePath: image("b"), mountPoint: folder("b"), format: "vhdx-ntfs" });
			await controller.mount({
				imagePath: image("b"),
				mountPoint: folder("b"),
				format: "vhdx-ntfs",
				chain: "chain-forked",
			});
			assert.equal(
				ps(`${dataPartition(image("b"))}.Guid`).out.toLowerCase(),
				`{${chainVhdxIdentity("chain-forked").partitionGuid(dataIndex)}}`,
			);
			assert.ok(readdirSync(folder("b")).includes("only-b.txt"));
		},
	);

	test.skipIf(!isElevatedWindows())(
		"two worktrees made from one base each get their chain's identity and show only their own files",
		{ timeout: 600_000 },
		async () => {
			const root = makeTempDir("atomic-windows-two-chains-");
			const repo = makeRepo(root, ["README.md"]);
			const snapshots = snapshotSettings(root);
			const prepared = await prepareSnapshotBase({ repoUrl: repo.url, snapshots, env: repo.env });
			const worktrees = [join(root, "first"), join(root, "second")];
			const inits = [];
			for (const cwd of worktrees) {
				const init = await initSnapshotWorktree({ cwd, baseId: prepared.base.baseId, snapshots, env: repo.env });
				unmountLater(init.imagePath, cwd);
				inits.push(init);
			}
			writeFileSync(join(worktrees[0]!, "first-only.txt"), "1");

			assert.notEqual(inits[0]!.chain, inits[1]!.chain);
			const guids = inits.map((init) => ps(`${dataPartition(init.imagePath)}.Guid`).out.toLowerCase());
			assert.notEqual(guids[0], guids[1]);
			assert.ok(!readdirSync(worktrees[1]!).includes("first-only.txt"));
		},
	);
});

describe("images that are detached to save (macOS and Windows)", () => {
	test("a base packaged from an existing image file is uploaded and cached", async () => {
		const root = makeTempDir("atomic-source-image-");
		const sourceImagePath = join(root, "source.img");
		writeSparseImage(sourceImagePath, 8 * 1024 * 1024);

		const prepared = await prepareSnapshotBase({ sourceImagePath, snapshots: snapshotSettings(root), env: {} });

		assert.equal(prepared.base.imageBytes, 8 * 1024 * 1024);
		assert.deepEqual(readFileSync(prepared.localBasePath), readFileSync(sourceImagePath));
	});

	test("a forced save reports the programs its detach cut off; a plain save reports none", async () => {
		const root = makeTempDir("atomic-detach-forced-");
		const controller: SnapshotMountController = {
			async mount({ mountPoint }) {
				mkdirSync(mountPoint, { recursive: true });
			},
			async unmount({ force }) {
				return force ? { forcedWhileInUse: ["vim (pid 7)"] } : undefined;
			},
		};
		const snapshots = snapshotSettings(root, controller);
		const sourceImagePath = join(root, "source.img");
		writeSparseImage(sourceImagePath, 8 * 1024 * 1024);
		const prepared = await prepareSnapshotBase({ sourceImagePath, snapshots, env: {} });
		const init = await initSnapshotWorktree({
			cwd: join(root, "a"),
			baseId: prepared.base.baseId,
			snapshots,
			env: {},
		});
		writeBlock(init.imagePath, 4096 * 7, 0xaa);

		const forced = await saveSnapshot({
			cwd: join(root, "a"),
			chain: init.chain,
			reason: "manual",
			force: true,
			snapshots,
			env: {},
		});
		writeBlock(init.imagePath, 4096 * 9, 0xbb);
		const plain = await saveSnapshot({
			cwd: join(root, "a"),
			chain: init.chain,
			reason: "manual",
			snapshots,
			env: {},
		});

		assert.equal(forced.saved, true, forced.saved ? "" : forced.error.message);
		assert.equal(plain.saved, true, plain.saved ? "" : plain.error.message);
		if (!forced.saved || !plain.saved) return;
		assert.deepEqual(forced.forcedWhileInUse, ["vim (pid 7)"]);
		assert.equal(plain.forcedWhileInUse, undefined);
	});

	test("a manual save detaches the image, saves, re-attaches it, and restores elsewhere byte for byte", async () => {
		const root = makeTempDir("atomic-detach-save-");
		const calls: string[] = [];
		const controller: SnapshotMountController = {
			async mount({ mountPoint }) {
				calls.push("mount");
				mkdirSync(mountPoint, { recursive: true });
			},
			async unmount() {
				calls.push("unmount");
			},
		};
		const snapshots = snapshotSettings(root, controller);
		const sourceImagePath = join(root, "source.img");
		writeSparseImage(sourceImagePath, 8 * 1024 * 1024);
		const prepared = await prepareSnapshotBase({ sourceImagePath, snapshots, env: {} });
		const init = await initSnapshotWorktree({
			cwd: join(root, "a"),
			baseId: prepared.base.baseId,
			snapshots,
			env: {},
		});
		writeBlock(init.imagePath, 4096 * 7, 0xaa);
		calls.length = 0;

		const saved = await saveSnapshot({
			cwd: join(root, "a"),
			chain: init.chain,
			reason: "manual",
			snapshots,
			env: {},
		});

		assert.equal(saved.saved, true, saved.saved ? "" : saved.error.message);
		assert.deepEqual(calls, ["unmount", "mount"]);
		const restored = await restoreSnapshot({ cwd: join(root, "b"), chain: init.chain, snapshots, env: {} });
		assert.equal(restored.status, "restored");
		if (restored.status !== "restored") return;
		assert.deepEqual(readFileSync(restored.imagePath), readFileSync(init.imagePath));
	});
});
