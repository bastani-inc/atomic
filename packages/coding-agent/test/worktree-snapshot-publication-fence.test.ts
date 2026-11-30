import assert from "node:assert/strict";
import { mkdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { test, vi } from "vitest";
import { GitSandbox } from "../../../test/helpers/worktree-snapshot.js";
import { MemorySnapshotBlobStore } from "../src/core/worktree-snapshot/blob-store.js";
import { captureWorktreeSnapshot } from "../src/core/worktree-snapshot/capture.js";
import { cleanInterruptedPublication, withPublicationFence } from "../src/core/worktree-snapshot/publication-fence.js";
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

test.skipIf(process.platform === "win32")(
	"fails closed on valid and dangling symlinks at the publication fence path with and without O_NOFOLLOW",
	async () => {
		const sandbox = new GitSandbox();
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
		try {
			const store = sandbox.path("repo.git");
			await mkdir(store);
			const parent = sandbox.path("parent");
			const fenceDir = join(parent, ".atomic-fence");
			await mkdir(fenceDir, { recursive: true });
			const realFenceTarget = sandbox.path("real-fence.json");
			await writeFile(realFenceTarget, JSON.stringify({ storeIdentity: "other", staging: "other" }));

			for (const simulatedPlatform of [process.platform, "win32"] as const) {
				Object.defineProperty(process, "platform", { ...platformDescriptor, value: simulatedPlatform });
				for (const [label, linkTarget] of [
					["valid-link", realFenceTarget],
					["dangling-link", sandbox.path("missing-fence-target")],
				] as const) {
					const name = `${label}-${simulatedPlatform}`;
					const target = join(parent, name);
					const fenceFile = join(fenceDir, name);
					await symlink(linkTarget, fenceFile);

					await assert.rejects(
						cleanInterruptedPublication(store, target, sandbox.path("staging"), async () => "cleaned"),
						/not a publication fence/,
					);
					await assert.rejects(
						withPublicationFence(
							store,
							target,
							sandbox.path("staging"),
							undefined,
							assert.fail,
							async () => "published",
						),
						/cannot verify that a previous Git worktree move has stopped/,
					);
				}
			}
		} finally {
			Object.defineProperty(process, "platform", platformDescriptor);
			sandbox.dispose();
		}
	},
);
