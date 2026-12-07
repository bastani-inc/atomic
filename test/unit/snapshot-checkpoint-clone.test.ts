import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "vitest";
import {
	bindStackParentBeforeMount,
	type CheckpointHead,
	forgetCheckpointClones,
	keepCheckpointClone,
	keptIdleReference,
	keptStackParent,
	openVerifiedKeptStackParent,
	sealStagedCheckpoint,
	stageCheckpointClone,
} from "../../packages/coding-agent/src/core/snapshots/checkpoint-clone.js";
import { readBackingFileStamp } from "../../packages/coding-agent/src/core/snapshots/image-platform.js";
import {
	CHECKPOINT_BINDING_FILENAME,
	readCheckpointBinding,
	writeCheckpointBinding,
} from "../../packages/coding-agent/src/core/snapshots/markers.js";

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
	// Matches withQuiescedImage releasing its temporary copy before keepCheckpointClone binds staged.
	unlinkSync(copyPath);
	await keepCheckpointClone(stateDir, staged, head, imagePath, new Date().toISOString());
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

	test("rejects a kept copy replaced or hard-linked before lookup or a binding without parentStamp", async () => {
		const { stateDir, imagePath, copyPath } = stateFolder();
		const kept = await keepSavedCopy(stateDir, imagePath, copyPath);
		const binding = (await readCheckpointBinding(stateDir))!;
		assert.ok(binding.parentStamp !== undefined, "keepCheckpointClone records parentStamp");

		// Before tampering: on Unix, openVerifiedKeptStackParent succeeds and returns a verified open descriptor;
		// on Windows it explicitly returns undefined because Node FileHandle.fd is a CRT descriptor, not a Win32 HANDLE.
		const opened = await openVerifiedKeptStackParent(stateDir, head, imagePath);
		if (process.platform === "win32") {
			assert.equal(opened, undefined, "openVerifiedKeptStackParent refuses on win32");
		} else {
			assert.ok(opened !== undefined, "unmodified bound copy verifies");
			assert.equal(opened.path, kept);
			await opened.handle.close();
		}

		// A binding missing parentStamp is never trusted for stacking or idle checks.
		const { parentStamp: _omitted, ...legacyBinding } = binding;
		await writeCheckpointBinding(stateDir, legacyBinding);
		assert.equal(await keptStackParent(stateDir, head, imagePath), undefined);
		assert.equal(await keptIdleReference(stateDir, head, imagePath), undefined);
		assert.equal(await openVerifiedKeptStackParent(stateDir, head, imagePath), undefined);

		// Restore full binding, then add an extra hard link: rejected as non-private.
		await writeCheckpointBinding(stateDir, binding);
		const extraLink = join(stateDir, "extra-link.img");
		linkSync(kept, extraLink);
		assert.equal(await keptStackParent(stateDir, head, imagePath), undefined);
		assert.equal(await keptIdleReference(stateDir, head, imagePath), undefined);
		assert.equal(await openVerifiedKeptStackParent(stateDir, head, imagePath), undefined);
		unlinkSync(extraLink);

		// Atomically replace the kept copy with a same-size regular single-link file: rejected by parentStamp.
		const swap = join(stateDir, "swap.tmp");
		writeFileSync(swap, Buffer.alloc(8192, 9));
		renameSync(swap, kept);
		assert.equal(await keptStackParent(stateDir, head, imagePath), undefined);
		assert.equal(await keptIdleReference(stateDir, head, imagePath), undefined);
		assert.equal(await openVerifiedKeptStackParent(stateDir, head, imagePath), undefined);
	});

	test("keepCheckpointClone declines staged copy replaced or modified during the upload gap", async () => {
		// 0. stageCheckpointClone rejects a copy replaced between post-diff stamp and link.
		{
			const { stateDir, copyPath } = stateFolder();
			const verifiedStamp = await readBackingFileStamp(copyPath);
			const swapped = join(stateDir, "post-diff-swap.tmp");
			writeFileSync(swapped, Buffer.alloc(8192, 0x99));
			renameSync(swapped, copyPath);
			const staged = await stageCheckpointClone(stateDir, copyPath, verifiedStamp);
			assert.equal(staged, undefined, "copy replaced after post-diff stamp must be rejected at staging");
			assert.deepEqual(clonesIn(stateDir), []);
		}

		// 1. Atomic replacement with a same-size regular file during upload gap.
		{
			const { stateDir, imagePath, copyPath } = stateFolder();
			const staged = await stageCheckpointClone(stateDir, copyPath);
			assert.ok(staged);
			unlinkSync(copyPath);
			const sealed = await sealStagedCheckpoint(staged);
			assert.ok(sealed);
			const swapped = join(stateDir, "upload-gap-swap.tmp");
			writeFileSync(swapped, Buffer.alloc(8192, 0xaa));
			renameSync(swapped, sealed.path);
			await keepCheckpointClone(stateDir, sealed, head, imagePath, new Date().toISOString());
			assert.equal(await readCheckpointBinding(stateDir), undefined, "replaced staged file must not be bound");
			assert.deepEqual(clonesIn(stateDir), []);
		}

		// 2. Same-inode modification during upload gap, even if mtime/atime are restored (ctime still moves).
		{
			const { stateDir, imagePath, copyPath } = stateFolder();
			chmodSync(copyPath, 0o400);
			const staged = await stageCheckpointClone(stateDir, copyPath);
			assert.ok(staged);
			unlinkSync(copyPath);
			const sealed = await sealStagedCheckpoint(staged);
			assert.ok(sealed);
			const beforeStat = statSync(sealed.path);
			chmodSync(sealed.path, 0o600);
			writeFileSync(sealed.path, Buffer.alloc(8192, 0xbb));
			chmodSync(sealed.path, 0o400);
			utimesSync(sealed.path, beforeStat.atime, beforeStat.mtime);
			await keepCheckpointClone(stateDir, sealed, head, imagePath, new Date().toISOString());
			assert.equal(
				await readCheckpointBinding(stateDir),
				undefined,
				"same-inode write + utimes rollback during upload gap must be caught by sealed ctimeNs",
			);
			assert.deepEqual(clonesIn(stateDir), []);
		}

		// 3. Valid sealed copy binds directly at its staged path with sealed ctimeNs intact (no second rename).
		{
			const { stateDir, imagePath, copyPath } = stateFolder();
			const verifiedStamp = await readBackingFileStamp(copyPath);
			const staged = await stageCheckpointClone(stateDir, copyPath, verifiedStamp);
			assert.ok(staged);
			unlinkSync(copyPath);
			const sealed = await sealStagedCheckpoint(staged);
			assert.ok(sealed?.witness.ctimeNs !== undefined);
			await keepCheckpointClone(stateDir, sealed, head, imagePath, new Date().toISOString());
			const binding = await readCheckpointBinding(stateDir);
			assert.ok(binding?.parentStamp !== undefined);
			assert.equal(join(stateDir, binding.parent!), sealed.path);
			assert.equal(binding.parentStamp.ctimeNs, String(sealed.witness.ctimeNs));
		}
	});

	test("refuses a kept copy replaced with a FIFO without blocking", async (context) => {
		if (process.platform === "win32") context.skip("POSIX FIFO test");
		const { stateDir, imagePath, copyPath } = stateFolder();
		const kept = await keepSavedCopy(stateDir, imagePath, copyPath);
		unlinkSync(kept);
		const mk = spawnSync("mkfifo", [kept]);
		if (mk.status !== 0) context.skip("mkfifo unavailable");
		assert.equal(await keptStackParent(stateDir, head, imagePath), undefined);
		assert.equal(await keptIdleReference(stateDir, head, imagePath), undefined);
		assert.equal(await openVerifiedKeptStackParent(stateDir, head, imagePath), undefined);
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
});
