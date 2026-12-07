import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, test, vi } from "vitest";
import {
	initSnapshotWorktree,
	listSnapshots,
	prepareSnapshotBase,
	quoteShellWord,
	readChainMarker,
	resolveWorktreeStateDir,
	restoreSnapshot,
	rollbackSnapshot,
	SnapshotError,
	type SnapshotMountController,
	saveSnapshot,
	writeChainMarker,
} from "../../packages/coding-agent/src/core/snapshots/index.js";
import { mountFolderOlderThanRestore, sha256OfFile } from "../helpers/snapshot-image-fixtures.js";

/** How a hard link into a worktree's image path fails, as on a file system without no-replace installs. */
const io = vi.hoisted(() => ({
	linkInto: undefined as
		| { readonly matches: (path: string) => boolean; readonly code: string; readonly before?: (path: string) => void }
		| undefined,
	refused: [] as string[],
	/** Runs right before each `lstat` of `path`. */
	lstatOf: undefined as { readonly path: string; readonly run: () => void } | undefined,
	/** Runs once, right before the next `rename` from `path`. */
	renameFrom: undefined as { readonly path: string; readonly run: () => void } | undefined,
}));
vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return {
		...fs,
		link: (async (from: string, to: string) => {
			const failing = io.linkInto;
			if (failing?.matches(String(to))) {
				io.refused.push(String(to));
				failing.before?.(String(to));
				throw Object.assign(new Error(`${failing.code}: link refused`), { code: failing.code });
			}
			return fs.link(from, to);
		}) as typeof fs.link,
		lstat: ((path: string, options?: unknown) => {
			const hook = io.lstatOf;
			if (hook && String(path) === hook.path) hook.run();
			return fs.lstat(path, options as never);
		}) as typeof fs.lstat,
		rename: (async (from: string, to: string) => {
			const hook = io.renameFrom;
			if (hook && String(from) === hook.path) {
				io.renameFrom = undefined;
				hook.run();
			}
			return fs.rename(from, to);
		}) as typeof fs.rename,
	};
});

const IMAGE_BYTES = 16 * 1024 * 1024;
const BLOCK = 4096;
const CHAIN = "installs";
const roots: string[] = [];

afterEach(() => {
	io.linkInto = undefined;
	io.lstatOf = undefined;
	io.renameFrom = undefined;
	io.refused.length = 0;
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Images mounted by folder, as the controller of the latest worktree set up here reports them. */
let mountedByFolder = new Map<string, string>();

function mountController(): SnapshotMountController {
	const mounted = new Map<string, string>();
	mountedByFolder = mounted;
	return {
		async createImage({ imagePath, sizeBytes }) {
			writeFileSync(imagePath, Buffer.alloc(sizeBytes, 0));
		},
		async mount({ imagePath, mountPoint }) {
			mkdirSync(mountPoint, { recursive: true });
			mounted.set(resolve(mountPoint), resolve(imagePath));
		},
		async unmount({ mountPoint }) {
			mounted.delete(resolve(mountPoint));
		},
		async isMounted(mountPoint) {
			return mounted.has(resolve(mountPoint));
		},
		async mountedImagePath(mountPoint) {
			return mounted.get(resolve(mountPoint));
		},
		async imageDigest({ imagePath }) {
			return [...mounted.values()].includes(resolve(imagePath)) ? undefined : sha256OfFile(imagePath);
		},
	};
}

function edit(imagePath: string, mountPoint: string, fill: number): void {
	const data = readFileSync(imagePath);
	data.fill(fill, BLOCK, 2 * BLOCK);
	writeFileSync(imagePath, data);
	writeFileSync(join(mountPoint, "edited.txt"), `${fill}\n`);
}

/** A chain at generation 2, and worktree B restored at generation 1 from another folder. */
async function behindHead() {
	const root = mkdtempSync(join(tmpdir(), "snap-no-clobber-"));
	roots.push(root);
	const storeDir = join(root, "store");
	mkdirSync(storeDir, { recursive: true });
	const snapshots = {
		on: true,
		storage: pathToFileURL(storeDir).toString(),
		imageSizeBytes: IMAGE_BYTES,
		baseCacheDir: join(root, "bases"),
		imageDir: join(root, "images"),
		mountController: mountController(),
	};
	const common = { agentDir: join(root, "agent"), env: {}, snapshots };
	const prepared = await prepareSnapshotBase({ imageSizeBytes: IMAGE_BYTES, envHash: "sha256:installs", ...common });
	const workA = join(root, "work-a");
	const init = await initSnapshotWorktree({ cwd: workA, baseId: prepared.base.baseId, chain: CHAIN, ...common });
	edit(init.imagePath, workA, 0x10);
	assert.equal((await saveSnapshot({ cwd: workA, chain: CHAIN, ...common })).saved, true);
	const workB = join(root, "work-b");
	await mountFolderOlderThanRestore(workB);
	const woke = await restoreSnapshot({ cwd: workB, chain: CHAIN, ...common });
	if (woke.status !== "restored") throw new Error(`unexpected ${woke.status}`);
	edit(init.imagePath, workA, 0x20);
	assert.equal((await saveSnapshot({ cwd: workA, chain: CHAIN, ...common })).saved, true);
	return { root, common, workA, imageA: init.imagePath, workB, imageB: woke.imagePath };
}

async function refusal(run: Promise<unknown>): Promise<SnapshotError> {
	const error = await run.then(
		() => assert.fail("the restore went ahead"),
		(caught: unknown) => caught,
	);
	assert.ok(error instanceof SnapshotError, String(error));
	return error;
}

/**
 * Puts another file with the same bytes at `path` and returns them. The original is kept at `keepAt`, so the new file
 * can't be given its inode.
 */
function replaceWithCopy(path: string, keepAt: string) {
	const bytes = readFileSync(path);
	renameSync(path, keepAt);
	writeFileSync(path, bytes);
	return bytes;
}

const asideNames = (imagePath: string) =>
	readdirSync(dirname(imagePath)).filter((name) => name.startsWith(".atomic-restore-prev-"));

describe("a restore installs the new image only where nothing else is at its path", () => {
	test("over an existing image on a file system that can't install without replacing, it puts the image back and says how to force it", async () => {
		const env = await behindHead();
		const before = readFileSync(env.imageB);
		io.linkInto = { matches: (path) => path === env.imageB, code: "ENOTSUP" };
		const error = await refusal(restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }));
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.retryable, false);
		assert.equal(
			error.message,
			`Filesystem for "${env.imageB}" does not support atomic no-replace install (ENOTSUP); keeping local image ` +
				"unchanged. Pass `force: true` to allow overwrite.",
		);
		assert.deepEqual(readFileSync(env.imageB), before);
		assert.deepEqual(asideNames(env.imageB), []);
	});

	test("an image aside that another file replaced is not put back, and the refusal names both files", async () => {
		const env = await behindHead();
		io.linkInto = {
			matches: (path) => path === env.imageB,
			code: "ENOTSUP",
			before: () => {
				const [aside] = asideNames(env.imageB);
				replaceWithCopy(join(dirname(env.imageB), aside!), join(env.root, "original-aside.img"));
			},
		};
		const error = await refusal(restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }));
		const [aside] = asideNames(env.imageB);
		const backup = join(dirname(env.imageB), aside!);
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.retryable, false);
		assert.equal(
			error.message,
			`Filesystem for "${env.imageB}" does not support atomic no-replace install (ENOTSUP), and the image it moved aside ` +
				`to "${backup}" couldn't be put back safely: that name no longer holds the file the restore moved there, or a ` +
				`file took its place at "${env.imageB}". Nothing was mounted or deleted. Check the files at both names: keep ` +
				`the one that holds your work at "${env.imageB}", then retry.`,
		);
	});

	test("an image aside that another file replaced is never moved into the image's path, even for a moment", async () => {
		const env = await behindHead();
		let aside = "";
		let replacement = Buffer.alloc(0);
		io.linkInto = {
			matches: (path) => path === env.imageB,
			code: "ENOTSUP",
			before: () => {
				aside = join(dirname(env.imageB), asideNames(env.imageB)[0]!);
				replacement = replaceWithCopy(aside, join(env.root, "original-aside.img"));
				// Were the restore to move that file to the image's path and look at it there, another program would take
				// the name aside first, so the file could not go back.
				io.lstatOf = {
					path: env.imageB,
					run: () => {
						if (!existsSync(aside)) writeFileSync(aside, "another program's file\n");
					},
				};
			},
		};
		const error = await refusal(restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }));
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.retryable, false);
		assert.equal(existsSync(env.imageB), false, "nothing was put at the image's path");
		assert.deepEqual(readFileSync(aside), replacement, "the file aside is where it was");
	});

	test("a folder that has another disk image mounted is refused, naming the image", async () => {
		const env = await behindHead();
		const other = join(env.root, "other.img");
		mountedByFolder.set(resolve(env.workB), other);
		const error = await refusal(restoreSnapshot({ cwd: env.workB, chain: CHAIN, force: true, ...env.common }));
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.retryable, false);
		assert.equal(
			error.message,
			`"${env.workB}" already has another disk image mounted ("${other}"); restoring here would hide or detach it. ` +
				"Unmount it first, or restore into another directory with `into`.",
		);
	});

	test("a current worktree whose folder has another image mounted by the time it is confirmed is refused", async () => {
		const env = await behindHead();
		const current = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, force: true, ...env.common });
		assert.equal(current.status, "restored", JSON.stringify(current));
		const other = join(env.root, "other.img");
		const controller = env.common.snapshots.mountController;
		const reported = controller.mountedImagePath!.bind(controller);
		let asked = 0;
		// The first look finds the worktree's own image; by the second, another one is mounted there.
		controller.mountedImagePath = async (folder) => (++asked >= 2 ? other : reported(folder));
		const error = await refusal(restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }));
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.retryable, false);
		assert.equal(
			error.message,
			`Mount point "${env.workB}" is currently mounted from "${other}" instead of "${env.imageB}"; refusing to treat it ` +
				"as current or overwrite it.",
		);
	});

	test("a mount the system refuses for lack of privileges is reported as that refusal, not a conversation-only restore", async () => {
		const env = await behindHead();
		const message = "Mounting a disk image needs administrator rights on this machine.";
		env.common.snapshots.mountController.mount = async () => {
			throw new SnapshotError({ code: "privileges", message, retryable: false });
		};
		const error = await refusal(restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }));
		assert.equal(error.code, "privileges");
		assert.equal(error.message, message);
	});

	test("a worktree behind the head whose record keeps no image stamp counts as changed when its files changed", async () => {
		const env = await behindHead();
		const { stateDir } = await resolveWorktreeStateDir(env.common.snapshots.imageDir, env.workB);
		const recorded = await readChainMarker(stateDir);
		assert.ok(recorded?.imageStamp && recorded.worktreeListingDigest, "the restore recorded the image and its files");
		const { imageStamp: _dropped, ...withoutStamp } = recorded;
		await writeChainMarker(stateDir, withoutStamp);
		writeFileSync(join(env.workB, "notes.txt"), "written after the restore\n");
		const before = readFileSync(env.imageB);

		const error = await refusal(restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }));
		const head = (await listSnapshots({ cwd: env.workB, chain: CHAIN, ...env.common })).head;
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.retryable, false);
		assert.equal(
			error.message,
			`Local worktree image "${env.imageB}" has unsaved changes or belongs to another state; keeping local files ` +
				`unchanged. Chain "${CHAIN}" moved on to generation 2 (saved ${head?.updatedAt} from another worktree or ` +
				"machine) since this worktree's generation 1. Run `atomic snapshots fork --new-chain --worktree " +
				`${quoteShellWord(env.workB)}\` to save local edits on a new chain, or \`atomic snapshots restore --chain ` +
				`${CHAIN} --into ${quoteShellWord(env.workB)} --force\` (force: true) to discard local edits and restore.`,
		);
		assert.deepEqual(readFileSync(env.imageB), before);
	});

	test("a worktree already at the head with unsaved changes in its files is refused, saying first how to save them in the chain, which keeps them", async () => {
		const env = await behindHead();
		const current = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, force: true, ...env.common });
		assert.equal(current.status, "restored", JSON.stringify(current));
		if (current.status !== "restored") return;
		edit(current.imagePath, env.workB, 0x30);
		const error = await refusal(restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }));
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.retryable, false);
		const worktree = quoteShellWord(env.workB);
		assert.equal(
			error.message,
			`"${env.workB}" already holds generation 2 of chain "${CHAIN}", and it has unsaved changes; nothing was ` +
				`restored, and its files are as they were. Run \`atomic snapshots save --worktree ${worktree} --chain ${CHAIN}\` to keep them ` +
				`in this chain, \`atomic snapshots fork --new-chain --worktree ${worktree}\` to keep them on a new chain, or ` +
				`\`atomic snapshots restore --force --into ${worktree}\` (force: true) to discard them and restore generation 2.`,
		);
		assert.equal(readFileSync(join(env.workB, "edited.txt"), "utf8"), "48\n");
		assert.equal(readFileSync(current.imagePath)[BLOCK], 0x30);

		// The save it lists first, what `atomic snapshots save --worktree` runs, makes the changes the chain's next generation.
		const kept = await saveSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common });
		assert.ok(kept.saved, kept.saved ? "" : kept.error.message);
		assert.equal(kept.generation, 3);
		const elsewhere = join(env.root, "work-c");
		await mountFolderOlderThanRestore(elsewhere);
		const restored = await restoreSnapshot({ cwd: elsewhere, chain: CHAIN, ...env.common });
		assert.equal(restored.status, "restored", JSON.stringify(restored));
		if (restored.status !== "restored") return;
		assert.equal(restored.generation, 3);
		assert.equal(readFileSync(restored.imagePath)[BLOCK], 0x30);
	});

	test("a folder put at the image's path while the restore staged is refused as not a regular file", async () => {
		const env = await behindHead();
		const controller = env.common.snapshots.mountController;
		const unmount = controller.unmount.bind(controller);
		controller.unmount = async (request) => {
			await unmount(request);
			rmSync(env.imageB);
			mkdirSync(env.imageB);
		};
		const error = await refusal(restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }));
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.retryable, false);
		assert.equal(error.message, `Target image path "${env.imageB}" is not a regular file; refusing to overwrite it.`);
		assert.deepEqual(readdirSync(env.imageB), []);
	});

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"an image path that can't be looked at once the worktree is detached is refused and leaves the worktree unmounted with restore.json kept",
		async () => {
			const env = await behindHead();
			const folder = dirname(env.imageB);
			const controller = env.common.snapshots.mountController;
			const unmount = controller.unmount.bind(controller);
			controller.unmount = async (request) => {
				await unmount(request);
				chmodSync(folder, 0o000);
			};
			try {
				const error = await refusal(restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }));
				assert.equal(error.code, "chain-conflict");
				assert.equal(error.retryable, false);
				assert.ok(
					error.message.startsWith(`Cannot stat target image "${env.imageB}" before swap: EACCES`),
					error.message,
				);
				assert.equal(mountedByFolder.has(resolve(env.workB)), false);
			} finally {
				chmodSync(folder, 0o700);
			}
			assert.equal(readdirSync(folder).includes("restore.json"), true);
		},
	);

	test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"an image path that can't be looked at is refused without mounting a worktree that wasn't mounted",
		async () => {
			const env = await behindHead();
			const folder = dirname(env.imageB);
			const controller = env.common.snapshots.mountController;
			await controller.unmount({ imagePath: env.imageB, mountPoint: env.workB, format: "xfs-raw" });
			const unmount = controller.unmount.bind(controller);
			controller.unmount = async (request) => {
				await unmount(request);
				chmodSync(folder, 0o000);
			};
			try {
				const error = await refusal(restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }));
				assert.ok(
					error.message.startsWith(`Cannot stat target image "${env.imageB}" before swap: EACCES`),
					error.message,
				);
				assert.equal(mountedByFolder.has(resolve(env.workB)), false);
			} finally {
				chmodSync(folder, 0o700);
			}
		},
	);

	test("a different file put at the image's path while the restore checked it is kept, and the worktree isn't mounted again", async () => {
		const env = await behindHead();
		const before = readFileSync(env.imageB);
		const controller = env.common.snapshots.mountController;
		const unmount = controller.unmount.bind(controller);
		controller.unmount = async (request) => {
			await unmount(request);
			// Once detached, the restore looks at the image's path three times: to find it, to check it, and to record
			// it before moving it aside. Another program replaces it just before the third.
			let looks = 0;
			io.lstatOf = {
				path: env.imageB,
				run: () => {
					looks += 1;
					if (looks === 3) replaceWithCopy(env.imageB, join(env.root, "checked-image.img"));
				},
			};
		};
		const error = await refusal(restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }));
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.retryable, false);
		assert.equal(
			error.message,
			`A different file appeared at "${env.imageB}" while the restore checked it; keeping it unchanged. Pass \`force: true\` ` +
				`to replace it. "${env.workB}" isn't mounted again, because "${env.imageB}" isn't the image ` +
				"that was mounted there.",
		);
		assert.deepEqual(readFileSync(env.imageB), before);
		assert.equal(mountedByFolder.has(resolve(env.workB)), false);
	});

	test("a different file put at the image's path as the restore moves it aside goes back, and the worktree isn't mounted again", async () => {
		const env = await behindHead();
		io.renameFrom = { path: env.imageB, run: () => replaceWithCopy(env.imageB, join(env.root, "checked-image.img")) };
		const before = readFileSync(env.imageB);
		const error = await refusal(restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }));
		assert.equal(error.code, "chain-conflict");
		assert.equal(
			error.message,
			`A different file appeared at "${env.imageB}" while the restore moved it aside; keeping it unchanged. Pass ` +
				`\`force: true\` to replace it. "${env.workB}" isn't mounted again, because "${env.imageB}" isn't the ` +
				"image that was mounted there.",
		);
		assert.deepEqual(readFileSync(env.imageB), before);
		assert.deepEqual(asideNames(env.imageB), []);
		assert.equal(mountedByFolder.has(resolve(env.workB)), false);
	});

	test("an image put back that another program replaces at once is moved aside again, and the refusal names both files", async () => {
		const env = await behindHead();
		io.linkInto = {
			matches: (path) => path === env.imageB,
			code: "ENOTSUP",
			before: () => {
				// The image aside is moved back; another program replaces it before the restore looks at it there.
				let replaced = false;
				io.lstatOf = {
					path: env.imageB,
					run: () => {
						if (replaced || !existsSync(env.imageB)) return;
						replaced = true;
						replaceWithCopy(env.imageB, join(env.root, "put-back-image.img"));
					},
				};
			},
		};
		const error = await refusal(restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }));
		const [aside] = asideNames(env.imageB);
		assert.ok(aside, "the replacement is moved aside");
		assert.equal(error.code, "chain-conflict");
		assert.ok(
			error.message.startsWith(
				`Filesystem for "${env.imageB}" does not support atomic no-replace install (ENOTSUP), and the image it moved ` +
					`aside to "${join(dirname(env.imageB), aside)}" couldn't be put back safely`,
			),
			error.message,
		);
	});

	test("an image path that can't be looked at when the restore starts is refused, saying why", async () => {
		const env = await behindHead();
		// The image's path is looked at first to confirm it lies in the image folder, then to inspect what is there.
		let looks = 0;
		io.lstatOf = {
			path: env.imageB,
			run: () => {
				looks += 1;
				if (looks === 2) {
					throw Object.assign(new Error(`EACCES: permission denied, lstat '${env.imageB}'`), { code: "EACCES" });
				}
			},
		};
		const error = await refusal(restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }));
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.retryable, false);
		assert.equal(
			error.message,
			`Cannot inspect existing target image "${env.imageB}": EACCES: permission denied, lstat '${env.imageB}'`,
		);
	});

	test("forced, it replaces the existing image there", async () => {
		const env = await behindHead();
		io.linkInto = { matches: (path) => path === env.imageB, code: "ENOTSUP" };
		const restored = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, force: true, ...env.common });
		assert.equal(restored.status, "restored", JSON.stringify(restored));
		assert.equal(readFileSync(env.imageB)[BLOCK], 0x20);
	});

	test("a file that appears at the path while the image is aside is kept, and so is the image aside", async () => {
		const env = await behindHead();
		io.linkInto = {
			matches: (path) => path === env.imageB,
			code: "EEXIST",
			before: () => writeFileSync(env.imageB, "someone else's file"),
		};
		const error = await refusal(restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }));
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.retryable, false);
		assert.equal(error.conflict, "head-advanced");
		assert.deepEqual([error.headGeneration, error.expectedGeneration], [2, 1]);
		const [aside] = asideNames(env.imageB);
		assert.ok(aside, "the image moved aside is kept");
		assert.equal(
			error.message,
			`A concurrent file appeared at "${env.imageB}" during swap; keeping both it and backup ` +
				`"${join(dirname(env.imageB), aside)}" unchanged.`,
		);
		assert.equal(readFileSync(env.imageB, "utf8"), "someone else's file");
	});

	test("on a file system that can't install without replacing, a file at the path keeps the image aside from going back", async () => {
		const env = await behindHead();
		io.linkInto = {
			matches: (path) => path === env.imageB,
			code: "ENOTSUP",
			before: () => writeFileSync(env.imageB, "someone else's file"),
		};
		const error = await refusal(restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common }));
		const [aside] = asideNames(env.imageB);
		assert.ok(aside, "the image moved aside is kept");
		assert.equal(error.code, "chain-conflict");
		assert.ok(
			error.message.startsWith(
				`Filesystem for "${env.imageB}" does not support atomic no-replace install (ENOTSUP), and the image it moved ` +
					`aside to "${join(dirname(env.imageB), aside)}" couldn't be put back safely`,
			),
			error.message,
		);
		assert.equal(readFileSync(env.imageB, "utf8"), "someone else's file");
	});

	test("a file that appears during swap of a rollback at the head reports no head-advanced conflict", async () => {
		const env = await behindHead();
		io.linkInto = {
			matches: (path) => path === env.imageA,
			code: "EEXIST",
			before: () => writeFileSync(env.imageA, "someone else's file"),
		};
		const error = await refusal(rollbackSnapshot({ cwd: env.workA, chain: CHAIN, generation: 1, ...env.common }));
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.conflict, undefined);
		assert.equal(error.headGeneration, undefined);
		assert.equal(error.expectedGeneration, undefined);
		assert.equal(readFileSync(env.imageA, "utf8"), "someone else's file");
	});

	/** Restores the chain into a new folder, with the install of its image failing with `code`. */
	async function intoNewFolder(code: string, before?: (path: string) => void, force?: false) {
		const env = await behindHead();
		const workC = join(env.root, "work-c");
		await mountFolderOlderThanRestore(workC);
		const images = resolve(env.common.snapshots.imageDir);
		io.refused.length = 0;
		io.linkInto = { matches: (path) => path.startsWith(images), code, ...(before ? { before } : {}) };
		const error = await refusal(
			restoreSnapshot({ cwd: workC, chain: CHAIN, ...(force !== undefined ? { force } : {}), ...env.common }),
		);
		const [target] = io.refused;
		assert.ok(target, "the install was tried");
		return { error, target };
	}

	test("into a folder with no image yet, a file that appears at the path first is kept", async () => {
		const { error, target } = await intoNewFolder("EEXIST", (path) => writeFileSync(path, "someone else's file"));
		assert.equal(error.code, "chain-conflict");
		assert.equal(error.retryable, false);
		assert.equal(
			error.message,
			`A local file appeared at "${target}" right before install; keeping it unchanged. Pass \`force: true\` to replace it.`,
		);
		assert.equal(readFileSync(target, "utf8"), "someone else's file");
	});

	test("into a folder with no image yet, force: false installs only where nothing is at the path, as no force does", async () => {
		const appeared = await intoNewFolder("EEXIST", (path) => writeFileSync(path, "someone else's file"), false);
		assert.equal(
			appeared.error.message,
			`A local file appeared at "${appeared.target}" right before install; keeping it unchanged. Pass \`force: true\` to replace it.`,
		);
		assert.equal(readFileSync(appeared.target, "utf8"), "someone else's file");
		const unsupported = await intoNewFolder("EPERM", undefined, false);
		assert.equal(
			unsupported.error.message,
			`Filesystem for "${unsupported.target}" does not support atomic no-replace install (EPERM); refusing to clobber ` +
				`"${unsupported.target}". Pass \`force: true\` to allow overwrite.`,
		);
		assert.equal(existsSync(unsupported.target), false);
	});

	test("into a folder with no image yet, on a file system that can't install without replacing, nothing is installed", async () => {
		const { error, target } = await intoNewFolder("EPERM");
		assert.equal(
			error.message,
			`Filesystem for "${target}" does not support atomic no-replace install (EPERM); refusing to clobber "${target}". ` +
				"Pass `force: true` to allow overwrite.",
		);
	});
});

describe("a restore whose mount fails puts the previous image back only over the restored image it checked", () => {
	/** Worktree B with a restore of the head into it about to fail to mount, and `beforeDiscard` run as that restore moves its image away. */
	async function failingMount(beforeDiscard: (imagePath: string) => void) {
		const env = await behindHead();
		const original = readFileSync(env.imageB);
		env.common.snapshots.mountController.mount = async () => {
			throw new Error("mount failed");
		};
		// The first move from the image's path puts the original aside; the second is the restored image's.
		io.renameFrom = {
			path: env.imageB,
			run: () => {
				io.renameFrom = { path: env.imageB, run: () => beforeDiscard(env.imageB) };
			},
		};
		const outcome = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common });
		assert.equal(outcome.status, "conversation-only");
		if (outcome.status !== "conversation-only") throw new Error("unreachable");
		const aside = asideNames(env.imageB).map((name) => join(dirname(env.imageB), name));
		return { env, original, outcome, aside };
	}

	const keptBoth = (imagePath: string, aside: string) =>
		` The restored image stays at "${imagePath}" because it may have been written to while mounted; your previous ` +
		`image is kept at "${aside}". Keep the one you want at "${imagePath}", delete the other, then retry.`;

	test("when the previous image aside was replaced while the mount failed, it isn't put back, and both stay", async () => {
		const env = await behindHead();
		env.common.snapshots.mountController.mount = async () => {
			const [aside] = asideNames(env.imageB);
			replaceWithCopy(join(dirname(env.imageB), aside!), join(env.root, "original-aside.img"));
			throw new Error("mount failed");
		};
		const outcome = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common });
		assert.equal(outcome.status, "conversation-only");
		if (outcome.status !== "conversation-only") throw new Error("unreachable");
		const aside = asideNames(env.imageB).map((name) => join(dirname(env.imageB), name));
		assert.equal(aside.length, 1);
		assert.ok(outcome.message.endsWith(keptBoth(env.imageB, aside[0]!)), outcome.message);
	});

	test("a mount helper's refusal code stays on the error that says both images stay", async () => {
		const env = await behindHead();
		env.common.snapshots.mountController.mount = async () => {
			const [aside] = asideNames(env.imageB);
			replaceWithCopy(join(dirname(env.imageB), aside!), join(env.root, "original-aside.img"));
			throw new SnapshotError({
				code: "io",
				message: "The disk belongs to another document.",
				retryable: false,
				helperCode: "other-document",
			});
		};
		const outcome = await restoreSnapshot({ cwd: env.workB, chain: CHAIN, ...env.common });
		assert.equal(outcome.status, "conversation-only");
		if (outcome.status !== "conversation-only") throw new Error("unreachable");
		const aside = asideNames(env.imageB).map((name) => join(dirname(env.imageB), name));
		assert.ok(outcome.message.endsWith(keptBoth(env.imageB, aside[0]!)), outcome.message);
		assert.equal(outcome.error?.code, "io");
		assert.equal(outcome.error?.helperCode, "other-document");
	});

	test("when the restored image can't be moved away, both stay and both are named", async () => {
		const { env, original, outcome, aside } = await failingMount(() => {
			throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
		});
		assert.equal(aside.length, 1);
		assert.ok(readFileSync(aside[0]!).equals(original), "the previous image stays aside");
		assert.ok(!readFileSync(env.imageB).equals(original), "the restored image stays at the path");
		assert.ok(outcome.message.endsWith(keptBoth(env.imageB, aside[0]!)), outcome.message);
	});

	test("when another file took the restored image's place, that file is kept at the path and the previous image stays aside", async () => {
		let other = Buffer.alloc(0);
		const { env, original, outcome, aside } = await failingMount((imagePath) => {
			other = replaceWithCopy(imagePath, `${imagePath}.restored`);
		});
		assert.equal(aside.length, 1);
		assert.ok(readFileSync(aside[0]!).equals(original), "the previous image stays aside");
		assert.ok(other.length > 0 && readFileSync(env.imageB).equals(other), "the other file stays at the path");
		assert.ok(outcome.message.endsWith(keptBoth(env.imageB, aside[0]!)), outcome.message);
	});
});
