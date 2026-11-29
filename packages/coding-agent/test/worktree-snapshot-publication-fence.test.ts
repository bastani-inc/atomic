import assert from "node:assert/strict";
import { mkdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test, vi } from "vitest";
import { GitSandbox } from "../../../test/helpers/worktree-snapshot.js";
import { MemorySnapshotBlobStore } from "../src/core/worktree-snapshot/blob-store.js";
import { captureWorktreeSnapshot } from "../src/core/worktree-snapshot/capture.js";
import { withPublicationFence } from "../src/core/worktree-snapshot/publication-fence.js";
import { restoreWorktree } from "../src/core/worktree-snapshot/restore.js";
import { DEFAULT_WORKTREE_SNAPSHOT_SETTINGS } from "../src/core/worktree-snapshot/settings.js";

const boundary = vi.hoisted(() => ({
	mkdir: undefined as ((directory: string) => Promise<void>) | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const fs = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...fs,
		mkdir: async (...args: Parameters<typeof fs.mkdir>) => {
			if (basename(String(args[0])) === ".atomic-fence") await boundary.mkdir?.(String(args[0]));
			return fs.mkdir(...args);
		},
	};
});

test("restores a checkout when a sibling clears the publication fence during mkdir (#6884)", async () => {
	const sandbox = new GitSandbox();
	try {
		const { clone } = await sandbox.remoteWithClone("repo");
		sandbox.write(join(clone, "README.md"), "keep this edit\n");
		const blobs = new MemorySnapshotBlobStore();
		const captured = await captureWorktreeSnapshot(clone, { blobs, settings: DEFAULT_WORKTREE_SNAPSHOT_SETTINGS });
		if (captured.status !== "captured") throw new Error(captured.status);
		const siblingStore = sandbox.path("sibling.git");
		await mkdir(siblingStore);
		boundary.mkdir = async (directory) => {
			boundary.mkdir = undefined;
			const parent = dirname(directory);
			await mkdir(parent, { recursive: true });
			await withPublicationFence(
				siblingStore,
				join(parent, "sibling"),
				join(parent, "sibling-staging"),
				undefined,
				assert.fail,
				async () => {
					await assert.rejects(mkdir(directory), { code: "EEXIST" });
				},
			);
			// Recursive mkdir checks an EEXIST with stat. The sibling's real cleanup has run between those calls.
			await stat(directory);
		};

		const restored = await restoreWorktree(captured.snapshot, { blobs, storeDir: sandbox.path("host") });

		assert.equal(boundary.mkdir, undefined, "the restore hit the injected mkdir interleaving");
		assert.equal(await readFile(join(restored.path, "README.md"), "utf8"), "keep this edit\n");
	} finally {
		boundary.mkdir = undefined;
		sandbox.dispose();
	}
});
