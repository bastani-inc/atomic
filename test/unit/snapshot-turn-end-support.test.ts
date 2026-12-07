import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import { resolveWorktreeStateDir, writeChainMarker } from "../../packages/coding-agent/src/core/snapshots/markers.js";
import { turnEndSupportForWorktree } from "../../packages/coding-agent/src/core/snapshots/turn-end.js";
import type { SnapshotMountController } from "../../packages/coding-agent/src/core/snapshots/types.js";

const scratch: string[] = [];

afterEach(() => {
	for (const directory of scratch.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function folders(): { readonly cwd: string; readonly imageDir: string; readonly root: string } {
	const root = mkdtempSync(join(tmpdir(), "atomic-turn-end-"));
	scratch.push(root);
	const cwd = join(root, "worktree");
	const imageDir = join(root, "images");
	mkdirSync(cwd, { recursive: true });
	mkdirSync(imageDir, { recursive: true });
	return { cwd, imageDir, root };
}

const noop = async () => {};
/** A controller with the mount methods every host gives, plus `extra`. */
function controller(extra: Partial<SnapshotMountController> = {}): SnapshotMountController {
	return {
		createImage: noop,
		mount: noop,
		unmount: noop,
		isMounted: async () => true,
		...extra,
	} as SnapshotMountController;
}

const CONTROLLER_CANT_PAUSE =
	"Turn-end snapshots are off: the host's mount controller can't copy or pause the worktree image while it is mounted, so snapshots are saved when the session ends or when you run `atomic snapshots save`.";
const MAC_WITH_HELPER =
	"Turn-end snapshots are off on macOS with a mount helper (snapshots.mountHelper): snapshots are saved when the session ends or when you run `atomic snapshots save`.";

describe("whether a worktree takes snapshots at each turn end", () => {
	test("a host controller that checkpoints the image is enough on its own, without testing the image folder", async () => {
		const at = folders();
		const support = await turnEndSupportForWorktree({
			...at,
			os: "linux",
			controller: controller({ checkpoint: async () => ({}) as never, freeze: noop, thaw: noop }),
		});
		assert.deepEqual(support, { supported: true });
	});

	test("a host controller that can only freeze, or only thaw, can't pause the image, so turn-end snapshots are off", async () => {
		const at = folders();
		for (const partial of [{ freeze: noop }, { thaw: noop }]) {
			const support = await turnEndSupportForWorktree({ ...at, os: "linux", controller: controller(partial) });
			assert.deepEqual(support, { supported: false, note: CONTROLLER_CANT_PAUSE });
		}
	});

	test("a host controller that freezes and thaws tests whether the image folder can make a quick copy", async () => {
		const at = folders();
		const support = await turnEndSupportForWorktree({
			...at,
			os: "linux",
			controller: controller({ freeze: noop, thaw: noop }),
		});
		assert.ok(support.quickCopy, "the image folder was tested");
		assert.equal(support.quickCopy.dir, at.imageDir);
		assert.equal(support.supported, support.quickCopy.supported);
	});

	test("on Linux without a mount helper or controller, the image folder is tested", async () => {
		const at = folders();
		const support = await turnEndSupportForWorktree({ ...at, os: "linux" });
		assert.ok(support.quickCopy, "the image folder was tested");
		assert.equal(support.supported, support.quickCopy.supported);
	});

	test("the folder tested is the one the worktree's chain marker says holds its image", async () => {
		const at = folders();
		const elsewhere = join(at.root, "images-elsewhere");
		mkdirSync(elsewhere, { recursive: true });
		const { worktreeId, stateDir } = await resolveWorktreeStateDir(at.imageDir, at.cwd);
		await writeChainMarker(stateDir, {
			version: 2,
			worktreeId,
			chain: "turn-end",
			generation: 1,
			snapshotId: "snap-1",
			manifestSha256: "",
			baseId: "base-1",
			baseRawSha256: "a".repeat(64),
			imagePath: join(elsewhere, "worktree.img"),
			mountPoint: at.cwd,
			imageFormat: "raw",
			imageBytes: 1024,
		} as never);
		const support = await turnEndSupportForWorktree({ ...at, os: "linux" });
		assert.equal(support.quickCopy?.dir, elsewhere);
	});

	test.skipIf(process.platform === "win32")(
		"when the worktree's state can't be read, the image folder itself is tested",
		async () => {
			const at = folders();
			// Another account could write to this image folder, so its markers are refused rather than read.
			chmodSync(at.imageDir, 0o777);
			const support = await turnEndSupportForWorktree({ ...at, os: "linux" });
			assert.equal(support.quickCopy?.dir, at.imageDir);
		},
	);

	test("on Linux with a mount helper, turn-end snapshots are on without testing the folder", async () => {
		const at = folders();
		assert.deepEqual(await turnEndSupportForWorktree({ ...at, os: "linux", mountHelper: "/usr/libexec/helper" }), {
			supported: true,
		});
	});

	test("on macOS without a mount helper or controller, the image folder is tested for clones", async () => {
		const at = folders();
		const support = await turnEndSupportForWorktree({ ...at, os: "darwin" });
		assert.ok(support.quickCopy, "the image folder was tested");
		assert.equal(support.quickCopy.dir, at.imageDir);
		assert.equal(support.supported, support.quickCopy.supported);
	});

	test("on macOS with a mount helper, turn-end snapshots are off without testing the folder", async () => {
		const at = folders();
		assert.deepEqual(
			await turnEndSupportForWorktree({ ...at, os: "darwin", mountHelper: "/run/atomic-helper.sock" }),
			{
				supported: false,
				note: MAC_WITH_HELPER,
			},
		);
	});
});
