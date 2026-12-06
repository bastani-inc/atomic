import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test, vi } from "vitest";
import type {
	SnapshotCheckpointContext,
	SnapshotMountController,
} from "../../packages/coding-agent/src/core/snapshots/types.js";

/** File system faults: a folder another program keeps writing into while it is listed, and a folder that can't be opened. */
const faults = vi.hoisted(() => ({
	writeWhileListing: undefined as string | undefined,
	written: 0,
	failOpen: undefined as string | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	const readdir = (async (...args: Parameters<typeof actual.readdir>) => {
		if (String(args[0]) === faults.writeWhileListing) {
			faults.written++;
			await actual.writeFile(join(String(args[0]), `still-${faults.written}.txt`), "another write");
		}
		return actual.readdir(...args);
	}) as typeof actual.readdir;
	const open = (async (...args: Parameters<typeof actual.open>) => {
		if (String(args[0]) === faults.failOpen) {
			throw Object.assign(new Error(`EMFILE: too many open files, open '${String(args[0])}'`), { code: "EMFILE" });
		}
		return actual.open(...args);
	}) as typeof actual.open;
	return { ...actual, readdir, open, default: { ...actual, readdir, open } };
});

vi.resetModules();
const { withQuiescedImage, writtenWhileDetachedNotice } = await import(
	"../../packages/coding-agent/src/core/snapshots/image-platform.js"
);

const tempDirs: string[] = [];

afterEach(() => {
	faults.writeWhileListing = undefined;
	faults.failOpen = undefined;
	faults.written = 0;
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		chmodAll(dir);
		rmSync(dir, { recursive: true, force: true });
	}
});

function chmodAll(dir: string): void {
	if (!existsSync(dir)) return;
	chmodSync(dir, 0o700);
	for (const name of readdirSync(dir)) {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) chmodAll(path);
	}
}

/** A worktree folder with a stand-in mount that covers it, as a real one does (another directory shows at its path). */
function worktree() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "atomic-detach-faults-")));
	tempDirs.push(root);
	const mountPoint = join(root, "wt");
	const image = join(root, "image");
	const covered = join(root, "covered");
	for (const dir of [mountPoint, image]) mkdirSync(dir);
	let mounted = false;
	const controller: SnapshotMountController = {
		async mount() {
			renameSync(mountPoint, covered);
			renameSync(image, mountPoint);
			mounted = true;
		},
		async unmount() {
			renameSync(mountPoint, image);
			renameSync(covered, mountPoint);
			mounted = false;
		},
		isMounted: async () => mounted,
	};
	const context: SnapshotCheckpointContext = {
		imagePath: join(root, "worktree.img"),
		mountPoint,
		format: "xfs-raw",
		chain: "c",
		generation: 2,
		baseId: "b",
	};
	writeFileSync(context.imagePath, "image");
	const save = () =>
		withQuiescedImage(controller, context, { releaseMount: false, keepMountedAfterSave: true }, async () => 1);
	return { root, mountPoint, controller, context, save, isMounted: () => mounted };
}

describe("a save whose worktree folder can't be checked or emptied while it is detached", () => {
	test("a folder something keeps writing into isn't mounted over, and the error says what to do", async () => {
		const w = worktree();
		await w.controller.mount(w.context);
		faults.writeWhileListing = w.mountPoint;

		await assert.rejects(w.save(), (error: Error) => {
			const kept = /Atomic kept what it found in "([^"]+)"; these are still in /u.exec(error.message);
			assert.ok(kept, error.message);
			assert.ok(kept[1]!.startsWith(join(w.root, ".wt.written-while-detached-")), kept[1]);
			assert.match(
				error.message,
				new RegExp(
					`^Nothing was saved\\. Something kept writing into "${escapeRegExp(w.mountPoint)}" while the save had the worktree detached, so Atomic didn't mount the worktree over it\\. ` +
						`Atomic kept what it found in "[^"]+"; these are still in "${escapeRegExp(w.mountPoint)}": still-\\d+\\.txt\\. ` +
						`Stop the program writing into "${escapeRegExp(w.mountPoint)}", move everything in it aside, then run \`atomic snapshots restore --chain c --into ${escapeRegExp(w.mountPoint)}\`\\. ` +
						"The worktree image still holds every change\\.$",
					"u",
				),
			);
			return true;
		});
		assert.equal(w.isMounted(), false, "the worktree isn't mounted over the folder");
	});

	test.runIf(process.platform === "linux")(
		"on Linux, a save that can't open the folder before mounting says it couldn't check it, and how to",
		async () => {
			const w = worktree();
			await w.controller.mount(w.context);
			faults.failOpen = w.mountPoint;

			const outcome = await w.save();

			assert.deepEqual(outcome.writtenWhileDetached, {
				unchecked: {
					folder: w.mountPoint,
					reason: `EMFILE: too many open files, open '${w.mountPoint}'`,
				},
			});
			assert.equal(
				writtenWhileDetachedNotice(outcome.writtenWhileDetached!, "linux"),
				`Atomic couldn't check the folder under the worktree at "${w.mountPoint}" for files written just before it was mounted again ` +
					`(EMFILE: too many open files, open '${w.mountPoint}'). If a program wrote into "${w.mountPoint}" during the save, ` +
					`leave the worktree, unmount it (\`sudo umount ${w.mountPoint}\`), look in "${w.mountPoint}" and move what you find out of it, ` +
					`then mount it again with \`cd ${w.root} && atomic snapshots restore --into ${w.mountPoint}\`.`,
			);
		},
	);
});

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
