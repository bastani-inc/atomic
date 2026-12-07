import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	bindIdleReferenceAfterWake,
	bindStackParentBeforeMount,
	type CheckpointHead,
	forgetCheckpointClones,
	keepCheckpointClone,
	keptIdleReference,
	keptStackParent,
	stageCheckpointClone,
} from "../../packages/coding-agent/src/core/snapshots/checkpoint-clone.js";
import {
	CHECKPOINT_BINDING_FILENAME,
	readCheckpointBinding,
	writeCheckpointBinding,
} from "../../packages/coding-agent/src/core/snapshots/markers.js";
import type { SnapshotMountController } from "../../packages/coding-agent/src/core/snapshots/types.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const head: CheckpointHead = {
	chain: "main",
	generation: 3,
	snapshotId: "snap-3",
	manifestSha256: "a".repeat(64),
};

/** A worktree state folder holding an image and a save's private copy of it. */
function stateFolder(): { readonly stateDir: string; readonly imagePath: string; readonly copyPath: string } {
	const root = mkdtempSync(join(tmpdir(), "atomic-checkpoint-clone-"));
	tempDirs.push(root);
	const stateDir = join(root, "wt-0123456789abcdef01234567");
	mkdirSync(stateDir, { mode: 0o700 });
	const imagePath = join(stateDir, "image.img");
	writeFileSync(imagePath, Buffer.alloc(8192, 1));
	const copyPath = join(stateDir, ".atomic-checkpoint-copy.img");
	writeFileSync(copyPath, Buffer.alloc(8192, 1));
	return { stateDir, imagePath, copyPath };
}

function clonesIn(stateDir: string): string[] {
	return readdirSync(stateDir).filter((name) => name.startsWith("checkpoint-") && name.endsWith(".img"));
}

async function keepSavedCopy(stateDir: string, imagePath: string, copyPath: string): Promise<string> {
	const staged = await stageCheckpointClone(stateDir, copyPath);
	assert.ok(staged, "the copy got a second name in the state folder");
	await keepCheckpointClone(stateDir, staged, head, imagePath);
	const [clone] = clonesIn(stateDir);
	return join(stateDir, clone!);
}

describe("the copy of the head's image a worktree keeps", () => {
	test("after a save, one copy is both the parent of the next layer and the idle reference", async () => {
		const { stateDir, imagePath, copyPath } = stateFolder();
		writeFileSync(join(stateDir, "checkpoint-left-by-a-killed-save.img"), "old");
		const kept = await keepSavedCopy(stateDir, imagePath, copyPath);
		assert.deepEqual(clonesIn(stateDir), [kept.slice(stateDir.length + 1)], "every other copy is removed");
		assert.equal(await keptStackParent(stateDir, head, imagePath), kept);
		assert.equal(await keptIdleReference(stateDir, head, imagePath), kept);
	});

	test("is used only for exactly the head it was kept for", async () => {
		const { stateDir, imagePath, copyPath } = stateFolder();
		await keepSavedCopy(stateDir, imagePath, copyPath);
		for (const other of [
			{ ...head, snapshotId: "snap-3-from-another-machine" },
			{ ...head, generation: 4 },
			{ ...head, chain: "fork" },
			{ ...head, manifestSha256: "b".repeat(64) },
		]) {
			assert.equal(await keptStackParent(stateDir, other, imagePath), undefined, JSON.stringify(other));
			assert.equal(await keptIdleReference(stateDir, other, imagePath), undefined, JSON.stringify(other));
		}
	});

	test("is not used once a restore installed another image file at the same path", async () => {
		const { stateDir, imagePath, copyPath } = stateFolder();
		await keepSavedCopy(stateDir, imagePath, copyPath);
		const installed = `${imagePath}.restored`;
		writeFileSync(installed, Buffer.alloc(8192, 1));
		renameSync(installed, imagePath);
		assert.equal(await keptStackParent(stateDir, head, imagePath), undefined);
		assert.equal(await keptIdleReference(stateDir, head, imagePath), undefined);
	});

	test("a binding that names a file outside the state folder's copies is ignored", async () => {
		const { stateDir, imagePath, copyPath } = stateFolder();
		await keepSavedCopy(stateDir, imagePath, copyPath);
		const binding = (await readCheckpointBinding(stateDir))!;
		for (const name of ["../image.img", "image.img", "/etc/passwd", "checkpoint-x.img/../../image.img"]) {
			await writeCheckpointBinding(stateDir, { ...binding, parent: name, idle: name });
			assert.equal(await readCheckpointBinding(stateDir), undefined, name);
			assert.equal(await keptStackParent(stateDir, head, imagePath), undefined, name);
		}
	});

	test("forgetting removes the binding and every copy", async () => {
		const { stateDir, imagePath, copyPath } = stateFolder();
		await keepSavedCopy(stateDir, imagePath, copyPath);
		await forgetCheckpointClones(stateDir);
		assert.equal(existsSync(join(stateDir, CHECKPOINT_BINDING_FILENAME)), false);
		assert.deepEqual(clonesIn(stateDir), []);
	});
});

describe("binding copies at a wake", () => {
	test("where the image can't be reflink-copied, a wake leaves no binding, so the next save is full", async () => {
		const { stateDir, imagePath, copyPath } = stateFolder();
		await keepSavedCopy(stateDir, imagePath, copyPath);
		// Not a regular file: no reflink copy of it can be made, wherever the test runs.
		rmSync(imagePath);
		mkdirSync(imagePath);
		await bindStackParentBeforeMount({ stateDir, imagePath, head });
		assert.equal(existsSync(join(stateDir, CHECKPOINT_BINDING_FILENAME)), false);
		assert.deepEqual(clonesIn(stateDir), []);
	});

	test("a mount that can't be paused gets no idle reference, and an earlier binding is dropped", async () => {
		const { stateDir, imagePath, copyPath } = stateFolder();
		await keepSavedCopy(stateDir, imagePath, copyPath);
		const controller: SnapshotMountController = {
			async mount() {},
			async unmount() {},
		};
		await bindIdleReferenceAfterWake({
			stateDir,
			imagePath,
			mountPoint: join(stateDir, "mnt"),
			format: "xfs-raw",
			head,
			controller,
		});
		assert.equal(existsSync(join(stateDir, CHECKPOINT_BINDING_FILENAME)), false);
		assert.deepEqual(clonesIn(stateDir), []);
	});
});
